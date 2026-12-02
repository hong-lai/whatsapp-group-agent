import {
    downloadMediaMessage,
    normalizeMessageContent,
    proto,
    type WAMessage,
    type WASocket,
} from '@whiskeysockets/baileys'
import logger from '@whiskeysockets/baileys/lib/Utils/logger.js'
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync } from 'fs'
import { basename, extname } from 'path'
import { Readable } from 'stream'
import { pipeline } from 'stream/promises'
import {
    getMessageMediaState,
    markMessagesDeleted,
    noteExhaustedMediaDownload,
    noteFailedMediaDownload,
    releaseFailedMediaDownload,
    shouldKeepMessageAfterFailedMedia,
    updateMessageMediaPath,
} from '../../../packages/shared/src/db/index.js'
import {
    buildMediaFilename,
    filenameTypeForMessage,
    getFilenameFormatSettings,
    uniqueMediaPath,
} from '../../../packages/shared/src/filenameFormat.js'
import { firstAvailableName, sanitizeFilename, withDeletedSuffix } from '../../../packages/shared/src/filenames.js'
import { hktStamp } from '../../../packages/shared/src/hkt.js'
import { log } from '../../../packages/shared/src/log.js'
import { enqueueMessageEvent } from '../../../packages/shared/src/queue/index.js'
import { config } from './config.js'
import { retryBackoffMs, sleep, waitMediaDownload } from './rateLimit.js'

export const fileTypes: Record<string, string> = {
    imageMessage: 'jpeg',
    videoMessage: 'mp4',
    ptvMessage: 'mp4',
    stickerMessage: 'webp',
    documentMessage: 'pdf',
    audioMessage: 'ogg',
}

export function isAlbumMediaType(messageType: string): boolean {
    return (
        messageType === 'imageMessage' ||
        messageType === 'videoMessage' ||
        messageType === 'ptvMessage'
    )
}

const mimeExtensions: Record<string, string> = {
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'text/plain': 'txt',
    'application/rtf': 'rtf',
    'application/zip': 'zip',
    'application/vnd.rar': 'rar',
    'application/x-7z-compressed': '7z',
    'image/jpeg': 'jpeg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'video/mp4': 'mp4',
}

export function originalMediaName(
    content: proto.IMessage | null | undefined,
    fallbackExt: string
): string | null {
    const media =
        content?.documentMessage ||
        content?.imageMessage ||
        content?.videoMessage ||
        content?.ptvMessage ||
        content?.audioMessage ||
        content?.stickerMessage
    if (!media) return null
    const named = media as {
        fileName?: string | null
        title?: string | null
        mimetype?: string | null
    }
    const raw = (named.fileName || named.title || '').trim()
    if (!raw) return null
    const name = basename(raw.replace(/\\/g, '/'))
    if (!name || name === '.' || name === '..') return null
    if (extname(name).length > 1) return name
    const mime = named.mimetype?.split(';')[0]?.trim().toLowerCase()
    const fromMime = mime ? mimeExtensions[mime] : undefined
    return `${name}.${fromMime || fallbackExt}`
}
export function contentForIngest(message: proto.IMessage | null | undefined): proto.IMessage | null | undefined {
    if (!message) return message
    if (message.imageMessage && message.associatedChildMessage) {
        const rest = { ...message, associatedChildMessage: null }
        return normalizeMessageContent(rest) || rest
    }
    return normalizeMessageContent(message) || message
}

/** iPhone Live Photo / motion-photo companion clips are a few seconds. A longer file is a real video. */
const LIVE_PHOTO_MAX_SECONDS = 6

function asProtoNumber(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null
    if (typeof value === 'bigint') {
        const n = Number(value)
        return Number.isFinite(n) ? n : null
    }
    if (typeof value === 'string' && value.trim() !== '') {
        const n = Number(value)
        return Number.isFinite(n) ? n : null
    }
    if (
        value &&
        typeof value === 'object' &&
        'toNumber' in value &&
        typeof (value as { toNumber: unknown }).toNumber === 'function'
    ) {
        try {
            const n = (value as { toNumber: () => number }).toNumber()
            return Number.isFinite(n) ? n : null
        } catch {
            return null
        }
    }
    return null
}

export function isLivePhotoMotionVideo(
    raw: proto.IMessage | null | undefined,
    content: proto.IMessage | null | undefined
): boolean {
    if (raw?.imageMessage) return false
    const video = content?.videoMessage || content?.ptvMessage || raw?.videoMessage || raw?.ptvMessage
    if (!video) return false
    // Android stamps motionPhotoPresentationOffsetMs on ordinary camera mp4s
    // (often 0, sometimes the poster-frame time). Duration is the guard:
    // a 1-minute VIDEO-*.mp4 is not the short Live Photo companion clip.
    const seconds = asProtoNumber(video.seconds)
    if (seconds != null && seconds > LIVE_PHOTO_MAX_SECONDS) return false

    const association = asProtoNumber(
        raw?.messageContextInfo?.messageAssociation?.associationType ??
            content?.messageContextInfo?.messageAssociation?.associationType
    )
    if (association === proto.MessageAssociation.AssociationType.MOTION_PHOTO) return true
    const paired = asProtoNumber(video.contextInfo?.pairedMediaType)
    if (paired === proto.ContextInfo.PairedMediaType.MOTION_PHOTO_CHILD) return true

    const offsetMs = asProtoNumber(video.motionPhotoPresentationOffsetMs)
    return (
        offsetMs != null &&
        offsetMs > 0 &&
        seconds != null &&
        seconds > 0 &&
        seconds <= LIVE_PHOTO_MAX_SECONDS
    )
}

export function messageForMediaDownload(m: WAMessage): WAMessage {
    const msg = m.message
    if (!msg?.imageMessage || !msg.associatedChildMessage) return m
    return { ...m, message: { ...msg, associatedChildMessage: null } }
}
export function suffixDeletedMediaFile(currentPath: string): string | null {
    const preferred = withDeletedSuffix(currentPath)
    if (preferred === currentPath) {
        return existsSync(currentPath) ? currentPath : null
    }
    if (existsSync(currentPath)) {
        const dest = firstAvailableName(preferred, existsSync)
        try {
            renameSync(currentPath, dest)
            return dest
        } catch (err) {
            log.warn({ err, from: currentPath, to: dest }, 'media.delete_rename_failed')
            if (existsSync(currentPath)) return currentPath
            if (existsSync(preferred)) return preferred
            return null
        }
    }
    return existsSync(preferred) ? preferred : null
}

async function persistMediaPath(messageId: string, filePath: string): Promise<string> {
    const isDeleted = await updateMessageMediaPath(messageId, filePath)
    if (!isDeleted) return filePath
    const deletedPath = suffixDeletedMediaFile(filePath)
    if (!deletedPath || deletedPath === filePath) return filePath
    await updateMessageMediaPath(messageId, deletedPath)
    log.info({ messageId, from: filePath, to: deletedPath }, 'media.deleted_renamed')
    return deletedPath
}

function enqueueMediaReady(meta: MediaStoreMeta, mediaPath: string): void {
    void enqueueMessageEvent({
        event: 'message.media_ready',
        messageId: meta.messageId,
        groupJid: meta.groupJid,
        messageType: meta.messageType,
        mediaPath,
        isHistory: meta.workflowIsHistory ?? meta.isHistory,
    })
}

const deferredDeletes = new Set<string>()

function applyDeferredDelete(messageId: string): void {
    if (!deferredDeletes.delete(messageId)) return
    void markDeletedAndRenameMedia([messageId])
}

export async function markDeletedAndRenameMedia(messageIds: string[]): Promise<void> {
    const deletable: string[] = []
    for (const messageId of messageIds) {
        if (inFlightMediaDownloads.has(messageId)) {
            deferredDeletes.add(messageId)
            log.info({ messageId }, 'messages.delete_deferred_media')
            continue
        }
        if (await shouldKeepMessageAfterFailedMedia(messageId)) {
            log.info({ messageId }, 'messages.delete_skipped_media_failed')
            continue
        }
        deletable.push(messageId)
    }
    if (deletable.length === 0) return
    const rows = await markMessagesDeleted(deletable)
    for (const row of rows) {
        if (!row.mediaPath) continue
        const deletedPath = suffixDeletedMediaFile(row.mediaPath)
        if (!deletedPath || deletedPath === row.mediaPath) continue
        await updateMessageMediaPath(row.messageId, deletedPath)
        log.info(
            { messageId: row.messageId, from: row.mediaPath, to: deletedPath },
            'media.deleted_renamed'
        )
    }
    for (const messageId of deletable) {
        void enqueueMessageEvent({
            event: 'message.deleted',
            messageId,
            groupJid: null,
            messageType: null,
            mediaPath: null,
            isHistory: false,
        })
    }
}

export type MediaStoreMeta = {
    messageId: string
    groupJid: string
    groupName: string
    messageType: string
    timestamp: number
    isHistory: boolean
    /** Queue flag. False runs workflows for a file that arrived in a reconnect gap. */
    workflowIsHistory?: boolean
    senderName: string
    albumIndex: number | null
}

function mediaErrorText(err: unknown): string {
    const parts: string[] = []
    const seen = new Set<unknown>()
    let current: unknown = err
    while (current != null && typeof current === 'object' && !seen.has(current)) {
        seen.add(current)
        const record = current as { message?: unknown; code?: unknown; cause?: unknown }
        if (typeof record.message === 'string') parts.push(record.message)
        if (typeof record.code === 'string') parts.push(record.code)
        current = record.cause
    }
    return parts.length > 0 ? parts.join('\n') : String(err)
}

function isTimeoutMediaError(err: unknown): boolean {
    const error = mediaErrorText(err)
    return error.includes('Connect Timeout') || error.includes('fetch failed')
}

function isRetryableMediaError(err: unknown): boolean {
    const error = mediaErrorText(err)
    return (
        isTimeoutMediaError(err) ||
        /timed out|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|ECONNRESET|ECONNREFUSED|EPIPE|ECONNABORTED|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT|UND_ERR_SOCKET|other side closed|terminated|socket hang up|Connection Closed|connection closed|Stream Errored|aborted|Premature close/i.test(
            error
        )
    )
}

// Baileys decrypts with httpBody.pipe(decrypt). Node's pipe() does not forward
// errors from the HTTP body, so a CDN socket close is an unhandled 'error' on
// that Readable and can exit the process. The listener is attached when pipe()
// runs and stays on that body after the patch is removed.
const originalReadablePipe = Readable.prototype.pipe
let mediaPipeDepth = 0

function mediaPipe(
    this: Readable,
    dest: NodeJS.WritableStream,
    opts?: { end?: boolean }
): NodeJS.WritableStream {
    const source = this
    source.on('error', function onSourceError(err: Error) {
        source.removeListener('error', onSourceError)
        const target = dest as unknown as { destroyed?: boolean; destroy: (error?: Error) => void }
        if (!target.destroyed) target.destroy(err)
    })
    return originalReadablePipe.call(source, dest, opts)
}

function beginMediaPipeGuard(): void {
    if (mediaPipeDepth === 0) {
        Readable.prototype.pipe = mediaPipe as typeof Readable.prototype.pipe
    }
    mediaPipeDepth += 1
}

function endMediaPipeGuard(): void {
    mediaPipeDepth = Math.max(0, mediaPipeDepth - 1)
    if (mediaPipeDepth === 0) Readable.prototype.pipe = originalReadablePipe
}

type MediaBump = {
    promise: Promise<never>
    reject: (err: Error) => void
}

function createMediaBump(): MediaBump {
    let reject: (err: Error) => void = () => {}
    const promise = new Promise<never>((_, rej) => {
        reject = rej
    })
    // Rejecting with no waiter (disconnect while idle) must not crash the process.
    promise.catch(() => {})
    return { promise, reject }
}

/** Bumped on every WhatsApp disconnect so in-flight media retries stop using a dead socket. */
let mediaSocketGeneration = 0
/** Rejected on disconnect so a hung CDN fetch or Baileys reupload cannot outlive the socket. */
let mediaBump = createMediaBump()
/** Messages waiting for a successful media download (survives reconnect). */
const pendingMediaDownloads = new Map<string, { m: WAMessage; meta: MediaStoreMeta }>()
/** Prevents concurrent downloads for the same message id. */
const inFlightMediaDownloads = new Set<string>()

export function bumpMediaSocketGeneration(): void {
    mediaSocketGeneration += 1
    const previous = mediaBump
    mediaBump = createMediaBump()
    previous.reject(new Error('Connection Closed'))
    // Aborted retries must not block recovery on the new socket.
    inFlightMediaDownloads.clear()
}

function rememberPendingMedia(m: WAMessage, meta: MediaStoreMeta): void {
    pendingMediaDownloads.set(meta.messageId, { m, meta })
}

function forgetPendingMedia(messageId: string): void {
    pendingMediaDownloads.delete(messageId)
}

function releaseMediaInFlight(messageId: string, sockGeneration: number): void {
    if (sockGeneration === mediaSocketGeneration) {
        inFlightMediaDownloads.delete(messageId)
    }
}

async function mediaAlreadyStored(messageId: string): Promise<boolean> {
    const state = await getMessageMediaState(messageId)
    return Boolean(state?.mediaPath)
}

function removePartialMedia(fileName: string): void {
    if (!existsSync(fileName)) return
    try {
        unlinkSync(fileName)
    } catch {
        // ignore leftover partials
    }
}

async function mediaDestPath(
    m: WAMessage,
    meta: MediaStoreMeta,
    fallbackExt: string
): Promise<string> {
    const { date: hktDate } = hktStamp(meta.timestamp)
    const safeFolderName = sanitizeFilename(meta.groupName, meta.groupJid)
    const folderPath = `${config.downloadDir}/${safeFolderName}/${hktDate}`
    if (!existsSync(folderPath)) {
        mkdirSync(folderPath, { recursive: true })
    }
    const originalName = originalMediaName(
        contentForIngest(m.message) || m.message,
        fallbackExt
    )
    const filenameType = filenameTypeForMessage(meta.messageType)
    const settings = await getFilenameFormatSettings()
    const typePattern = filenameType ? settings[filenameType] : settings.images
    return uniqueMediaPath(
        folderPath,
        buildMediaFilename(typePattern, {
            timestamp: meta.timestamp,
            originalName,
            groupName: meta.groupName,
            messageId: meta.messageId,
            mediaIndex: meta.albumIndex,
            senderName: meta.senderName,
            mediaPath: `media.${fallbackExt}`,
        }),
        existsSync
    )
}

async function downloadMediaOnce(
    m: WAMessage,
    sock: WASocket,
    fileName: string
): Promise<void> {
    const partial = `${fileName}.${process.hrtime.bigint()}.part`
    const bumpPromise = mediaBump.promise
    let abandoned = false
    let stream: Readable | undefined
    // Queue wait is outside the CDN timeout. A history page can enqueue dozens
    // of downloads; counting that wait against the timeout marked them failed.
    await waitMediaDownload()
    const attempt = (async () => {
        if (abandoned) throw new Error('media download timed out')
        // Baileys waits forever inside reuploadRequest when the CDN returns 404/410.
        beginMediaPipeGuard()
        try {
            stream = (await downloadMediaMessage(
                messageForMediaDownload(m),
                'stream',
                {},
                {
                    logger,
                    reuploadRequest: sock.updateMediaMessage,
                }
            )) as Readable
        } finally {
            endMediaPipeGuard()
        }
        if (abandoned) {
            stream.destroy()
            throw new Error('Connection Closed')
        }
        try {
            await pipeline(stream, createWriteStream(partial))
        } catch (err) {
            stream.destroy()
            removePartialMedia(partial)
            throw err
        }
        if (abandoned) {
            removePartialMedia(partial)
            throw new Error('Connection Closed')
        }
        renameSync(partial, fileName)
    })()
    // A loser of the race must not surface as an unhandled rejection.
    attempt.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new Error('media download timed out')),
            Math.max(1_000, config.mediaDownloadTimeoutMs)
        )
    })
    timeout.catch(() => {})
    try {
        await Promise.race([attempt, bumpPromise, timeout])
    } catch (err) {
        abandoned = true
        stream?.destroy()
        removePartialMedia(partial)
        throw err
    } finally {
        if (timer) clearTimeout(timer)
    }
}

function logMediaDownloadFailure(
    err: unknown,
    meta: MediaStoreMeta,
    attempts: number
): void {
    deferredDeletes.delete(meta.messageId)
    noteFailedMediaDownload(meta.messageId)
    noteExhaustedMediaDownload(meta.messageId)
    if (meta.isHistory && isTimeoutMediaError(err)) {
        log.debug(
            {
                messageId: meta.messageId,
                groupJid: meta.groupJid,
                groupName: meta.groupName,
                messageType: meta.messageType,
                attempts,
            },
            'media.history_unavailable'
        )
        return
    }
    log.warn(
        {
            err,
            messageId: meta.messageId,
            groupJid: meta.groupJid,
            groupName: meta.groupName,
            messageType: meta.messageType,
            isHistory: meta.isHistory,
            attempts,
        },
        'media.download_failed'
    )
}

async function retryMediaDownload(
    m: WAMessage,
    sock: WASocket,
    meta: MediaStoreMeta,
    fileName: string,
    firstErr: unknown,
    sockGeneration: number
): Promise<boolean> {
    const maxAttempts = Math.max(1, config.mediaRetryMaxAttempts)
    let err = firstErr

    const abortedByReconnect = (attempt: number): boolean => {
        if (sockGeneration === mediaSocketGeneration) return false
        log.info(
            {
                messageId: meta.messageId,
                groupJid: meta.groupJid,
                attempt,
            },
            'media.retry_aborted_reconnect'
        )
        return true
    }

    for (let failedAttempt = 1; failedAttempt < maxAttempts; failedAttempt++) {
        if (abortedByReconnect(failedAttempt)) return false
        if (!isRetryableMediaError(err)) {
            forgetPendingMedia(meta.messageId)
            logMediaDownloadFailure(err, meta, failedAttempt)
            return false
        }
        const nextAttempt = failedAttempt + 1
        const delayMs = retryBackoffMs(failedAttempt, config.mediaRetryMinMs, config.mediaRetryMaxMs)
        log.warn(
            {
                err,
                messageId: meta.messageId,
                groupJid: meta.groupJid,
                groupName: meta.groupName,
                messageType: meta.messageType,
                isHistory: meta.isHistory,
                attempt: failedAttempt,
                nextAttempt,
                maxAttempts,
                delayMs,
            },
            'media.download_retry'
        )
        await sleep(delayMs)
        // Disconnect may have happened during backoff — re-check before touching the socket.
        if (abortedByReconnect(failedAttempt)) return false
        if (await mediaAlreadyStored(meta.messageId)) {
            forgetPendingMedia(meta.messageId)
            return true
        }
        try {
            await downloadMediaOnce(m, sock, fileName)
            const storedPath = await persistMediaPath(meta.messageId, fileName)
            forgetPendingMedia(meta.messageId)
            enqueueMediaReady(meta, storedPath)
            log.info(
                {
                    messageId: meta.messageId,
                    groupJid: meta.groupJid,
                    groupName: meta.groupName,
                    attempt: nextAttempt,
                    maxAttempts,
                    fileName: storedPath,
                },
                'media.download_recovered'
            )
            return true
        } catch (nextErr) {
            err = nextErr
        }
    }
    if (sockGeneration !== mediaSocketGeneration) return false
    forgetPendingMedia(meta.messageId)
    logMediaDownloadFailure(err, meta, maxAttempts)
    return false
}

export async function storeMediaFile(
    m: WAMessage,
    sock: WASocket,
    meta: MediaStoreMeta
): Promise<string | null> {
    const fallbackExt = fileTypes[meta.messageType]
    if (!fallbackExt) return null
    if (isLivePhotoMotionVideo(m.message, contentForIngest(m.message))) return null
    if (await mediaAlreadyStored(meta.messageId)) {
        forgetPendingMedia(meta.messageId)
        return null
    }
    if (inFlightMediaDownloads.has(meta.messageId)) {
        // Refresh the WAMessage so reconnect recovery uses the latest payload.
        rememberPendingMedia(m, meta)
        return null
    }

    inFlightMediaDownloads.add(meta.messageId)
    rememberPendingMedia(m, meta)
    let recoveredNow = false
    const logDownload = meta.isHistory ? log.debug.bind(log) : log.info.bind(log)
    logDownload(
        {
            messageId: meta.messageId,
            groupJid: meta.groupJid,
            groupName: meta.groupName,
            messageType: meta.messageType,
            isHistory: meta.isHistory,
        },
        'media.download_started'
    )
    const sockGeneration = mediaSocketGeneration
    let handoffToRetry = false
    let storedPath: string | null = null
    try {
        const fileName = await mediaDestPath(m, meta, fallbackExt)
        try {
            await downloadMediaOnce(m, sock, fileName)
            storedPath = await persistMediaPath(meta.messageId, fileName)
            forgetPendingMedia(meta.messageId)
            enqueueMediaReady(meta, storedPath)
            recoveredNow = true
        } catch (err) {
            const maxAttempts = Math.max(1, config.mediaRetryMaxAttempts)
            if (isRetryableMediaError(err) && maxAttempts > 1) {
                handoffToRetry = true
                void retryMediaDownload(m, sock, meta, fileName, err, sockGeneration)
                    .catch((retryErr) => {
                        log.warn(
                            {
                                err: retryErr,
                                messageId: meta.messageId,
                                groupJid: meta.groupJid,
                            },
                            'media.retry_loop_failed'
                        )
                    })
                    .then(async (recovered) => {
                        if (!recovered) return false
                        try {
                            await releaseFailedMediaDownload(meta.messageId)
                        } catch (releaseErr) {
                            log.warn(
                                { err: releaseErr, messageId: meta.messageId },
                                'media.keep_release_failed'
                            )
                        }
                        return true
                    })
                    .finally(() => {
                        releaseMediaInFlight(meta.messageId, sockGeneration)
                    })
                    .then((recovered) => {
                        if (recovered) applyDeferredDelete(meta.messageId)
                    })
                return null
            }
            forgetPendingMedia(meta.messageId)
            logMediaDownloadFailure(err, meta, 1)
            return null
        }
        if (recoveredNow) {
            try {
                await releaseFailedMediaDownload(meta.messageId)
            } catch (releaseErr) {
                log.warn(
                    { err: releaseErr, messageId: meta.messageId },
                    'media.keep_release_failed'
                )
            }
        }
    } finally {
        if (!handoffToRetry) releaseMediaInFlight(meta.messageId, sockGeneration)
    }
    if (recoveredNow) applyDeferredDelete(meta.messageId)
    return storedPath
}

export async function recoverPendingMediaDownloads(sock: WASocket): Promise<void> {
    if (config.skipMediaDownload || pendingMediaDownloads.size === 0) return
    const pending = [...pendingMediaDownloads.values()]
    log.info({ count: pending.length }, 'media.recover_pending')
    for (const { m, meta } of pending) {
        if (await mediaAlreadyStored(meta.messageId)) {
            forgetPendingMedia(meta.messageId)
            continue
        }
        if (inFlightMediaDownloads.has(meta.messageId)) continue
        void storeMediaFile(m, sock, { ...meta, isHistory: true }).catch((err) => {
            log.warn(
                { err, messageId: meta.messageId, groupJid: meta.groupJid },
                'media.recover_failed'
            )
        })
    }
}
