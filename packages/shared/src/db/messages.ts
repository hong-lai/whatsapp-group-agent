import { hktStamp } from '../hkt.js'
import { pool } from './pool.js'

export type MessageRow = {
    messageId: string
    groupJid: string
    senderJid: string | null
    messageSecret: string | null
    messageType: string
    textContent: string | null
    mediaPath: string | null
    replyToId: string | null
    quotedMessage: string | null
    albumParentId: string | null
    albumIndex: number | null
    albumExpectedImages?: number | null
    albumExpectedVideos?: number | null
    timestamp: number
    isEdited: boolean
    isHistory: boolean
    isForwarded: boolean
    fileName?: string | null
}

export async function insertMessage(row: MessageRow): Promise<void> {
    await pool.query(
        `INSERT INTO messages (
            message_id, group_jid, sender_jid, message_secret, message_type,
            text_content, media_path, file_name, reply_to_id, quoted_message, album_parent_id,
            album_index, album_expected_images, album_expected_videos,
            timestamp, is_edited, is_deleted, is_history, is_forwarded
         ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
            to_timestamp($15), $16, FALSE, $17, $18
         )
         ON CONFLICT (message_id) DO UPDATE SET
            message_secret = COALESCE(messages.message_secret, EXCLUDED.message_secret),
            file_name = COALESCE(messages.file_name, EXCLUDED.file_name),
            album_parent_id = COALESCE(EXCLUDED.album_parent_id, messages.album_parent_id),
            album_index = COALESCE(EXCLUDED.album_index, messages.album_index),
            album_expected_images = COALESCE(
                NULLIF(EXCLUDED.album_expected_images, 0),
                NULLIF(messages.album_expected_images, 0)
            ),
            album_expected_videos = COALESCE(
                NULLIF(EXCLUDED.album_expected_videos, 0),
                NULLIF(messages.album_expected_videos, 0)
            ),
            quoted_message = COALESCE(NULLIF(BTRIM(messages.quoted_message), ''), EXCLUDED.quoted_message),
            reply_to_id = COALESCE(messages.reply_to_id, EXCLUDED.reply_to_id),
            is_forwarded = messages.is_forwarded OR EXCLUDED.is_forwarded`,
        [
            row.messageId,
            row.groupJid,
            row.senderJid,
            row.messageSecret,
            row.messageType,
            row.textContent,
            row.mediaPath,
            row.fileName ?? null,
            row.replyToId,
            row.quotedMessage,
            row.albumParentId,
            row.albumIndex,
            row.albumExpectedImages ?? null,
            row.albumExpectedVideos ?? null,
            row.timestamp,
            row.isEdited,
            row.isHistory,
            row.isForwarded,
        ]
    )
}

export async function updateAlbumExpected(
    messageId: string,
    expectedImages: number | null,
    expectedVideos: number | null
): Promise<void> {
    if (
        (expectedImages == null || expectedImages <= 0) &&
        (expectedVideos == null || expectedVideos <= 0)
    ) {
        return
    }
    await pool.query(
        `UPDATE messages
         SET album_expected_images = COALESCE(NULLIF($2, 0), album_expected_images),
             album_expected_videos = COALESCE(NULLIF($3, 0), album_expected_videos)
         WHERE message_id = $1 AND message_type = 'albumMessage'`,
        [messageId, expectedImages, expectedVideos]
    )
}

export async function updateAlbumLink(
    messageId: string,
    albumParentId: string | null,
    albumIndex: number | null
): Promise<void> {
    if (!albumParentId && albumIndex == null) return
    await pool.query(
        `UPDATE messages
         SET album_parent_id = COALESCE($2, album_parent_id),
             album_index = COALESCE($3, album_index)
         WHERE message_id = $1`,
        [messageId, albumParentId, albumIndex]
    )
}

export async function updateMessageMediaPath(messageId: string, mediaPath: string): Promise<boolean> {
    const result = await pool.query<{ is_deleted: boolean }>(
        'UPDATE messages SET media_path = $1 WHERE message_id = $2 RETURNING is_deleted',
        [mediaPath, messageId]
    )
    return Boolean(result.rows[0]?.is_deleted)
}

export async function hasMessage(messageId: string): Promise<boolean> {
    const result = await pool.query('SELECT 1 FROM messages WHERE message_id = $1 LIMIT 1', [messageId])
    return (result.rowCount ?? 0) > 0
}

/** Media download state for an existing row. `undefined` if the message is unknown. */
export async function getMessageMediaState(
    messageId: string
): Promise<{ mediaPath: string | null; isDeleted: boolean } | undefined> {
    const result = await pool.query<{ media_path: string | null; is_deleted: boolean }>(
        'SELECT media_path, is_deleted FROM messages WHERE message_id = $1',
        [messageId]
    )
    const row = result.rows[0]
    if (!row) return undefined
    return { mediaPath: row.media_path, isDeleted: row.is_deleted }
}

export async function markMessageForwarded(messageId: string): Promise<void> {
    await pool.query(
        `UPDATE messages SET is_forwarded = TRUE WHERE message_id = $1 AND is_forwarded = FALSE`,
        [messageId]
    )
}

export async function getStoredMessageContent(messageId: string): Promise<string | null> {
    const result = await pool.query<{ text_content: string | null }>(
        'SELECT text_content FROM messages WHERE message_id = $1',
        [messageId]
    )
    return result.rows[0]?.text_content ?? null
}

/** Message calendar date in Asia/Hong_Kong (`YYYY-MM-DD`), or null if missing. */
export async function getMessageHktDate(messageId: string): Promise<string | null> {
    const result = await pool.query<{ timestamp: string | null }>(
        `SELECT EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE message_id = $1
         LIMIT 1`,
        [messageId]
    )
    const raw = result.rows[0]?.timestamp
    if (raw == null) return null
    const epoch = Number(raw)
    if (!Number.isFinite(epoch)) return null
    return hktStamp(epoch).date
}

/** Fields Baileys needs via `getMessage` for retries and encrypted edit unwrap. */
export async function getStoredMessageForGetMessage(
    messageId: string
): Promise<{ text: string | null; messageSecret: string | null } | undefined> {
    const result = await pool.query<{
        text_content: string | null
        message_secret: string | null
    }>(
        'SELECT text_content, message_secret FROM messages WHERE message_id = $1',
        [messageId]
    )
    const row = result.rows[0]
    if (!row) return undefined
    return {
        text: row.text_content,
        messageSecret: row.message_secret,
    }
}

export type LatestGroupMessage = {
    messageId: string
    senderJid: string | null
    timestamp: number
}

async function getGroupMessageAnchor(
    groupJid: string,
    direction: 'latest' | 'oldest'
): Promise<LatestGroupMessage | undefined> {
    const order = direction === 'latest' ? 'DESC' : 'ASC'
    const result = await pool.query<{
        message_id: string
        sender_jid: string | null
        timestamp: string | null
    }>(
        `SELECT
            message_id,
            sender_jid,
            EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE group_jid = $1 AND timestamp IS NOT NULL
         ORDER BY timestamp ${order}, message_id ${order}
         LIMIT 1`,
        [groupJid]
    )
    const row = result.rows[0]
    if (!row?.timestamp) return undefined
    return {
        messageId: row.message_id,
        senderJid: row.sender_jid,
        timestamp: Number(row.timestamp),
    }
}

export async function getLatestGroupMessage(groupJid: string): Promise<LatestGroupMessage | undefined> {
    return getGroupMessageAnchor(groupJid, 'latest')
}

export async function getOldestGroupMessage(groupJid: string): Promise<LatestGroupMessage | undefined> {
    return getGroupMessageAnchor(groupJid, 'oldest')
}

/** Newest live (`is_history = false`) timestamp per group, in unix seconds. */
export async function listGroupLiveHeadTimestamps(): Promise<Map<string, number>> {
    const result = await pool.query<{ group_jid: string; timestamp: string | null }>(
        `SELECT group_jid,
                EXTRACT(EPOCH FROM MAX(timestamp))::bigint::text AS timestamp
         FROM messages
         WHERE is_history = FALSE AND timestamp IS NOT NULL
         GROUP BY group_jid`
    )
    const heads = new Map<string, number>()
    for (const row of result.rows) {
        const timestamp = Number(row.timestamp)
        if (!row.group_jid || !Number.isFinite(timestamp)) continue
        heads.set(row.group_jid, timestamp)
    }
    return heads
}

export type ReconnectGapMessage = {
    messageId: string
    groupJid: string
    messageType: string
    mediaPath: string | null
}

/**
 * History rows at or after the newest live message in the same group.
 * Those are messages ingested from a reconnect gap. Older backfill is excluded.
 */
export async function listReconnectGapMessages(): Promise<ReconnectGapMessage[]> {
    const result = await pool.query<{
        message_id: string
        group_jid: string
        message_type: string
        media_path: string | null
    }>(
        `SELECT m.message_id, m.group_jid, m.message_type, m.media_path
         FROM messages m
         JOIN (
            SELECT group_jid, MAX(timestamp) AS live_head
            FROM messages
            WHERE is_history = FALSE AND timestamp IS NOT NULL
            GROUP BY group_jid
         ) live ON live.group_jid = m.group_jid
         WHERE m.is_history = TRUE
           AND m.is_deleted = FALSE
           AND m.timestamp >= live.live_head
           AND NOT EXISTS (
                SELECT 1 FROM workflow_runs w WHERE w.message_id = m.message_id
           )
         ORDER BY m.timestamp ASC, m.message_id ASC`
    )
    return result.rows.map((row) => ({
        messageId: row.message_id,
        groupJid: row.group_jid,
        messageType: row.message_type,
        mediaPath: row.media_path,
    }))
}

export type MissingMediaMessage = {
    groupJid: string
    messageId: string
    senderJid: string | null
    timestamp: number
}

/** Media rows with no file. `stickerMessage` is not included by the caller. */
export async function listMissingMediaMessages(
    groupJids: string[],
    messageTypes: string[]
): Promise<MissingMediaMessage[]> {
    if (groupJids.length === 0 || messageTypes.length === 0) return []
    const result = await pool.query<{
        group_jid: string
        message_id: string
        sender_jid: string | null
        timestamp: string | null
    }>(
        `SELECT
            group_jid,
            message_id,
            sender_jid,
            EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE group_jid = ANY($1::text[])
           AND media_path IS NULL
           AND is_deleted = FALSE
           AND timestamp IS NOT NULL
           AND message_type = ANY($2::text[])
         ORDER BY group_jid, timestamp, message_id`,
        [groupJids, messageTypes]
    )
    return result.rows.flatMap((row) => {
        const timestamp = Number(row.timestamp)
        if (!Number.isFinite(timestamp)) return []
        return [
            {
                groupJid: row.group_jid,
                messageId: row.message_id,
                senderJid: row.sender_jid,
                timestamp,
            },
        ]
    })
}

export type MissingMediaSpan = {
    groupJid: string
    missingCount: number
    oldestTimestamp: number
    newestTimestamp: number
    newestMessageId: string
    newestSenderJid: string | null
}

/** Media rows with no file, grouped by chat. `stickerMessage` is not included. */
export async function listMissingMediaSpans(
    groupJids: string[],
    messageTypes: string[]
): Promise<MissingMediaSpan[]> {
    if (groupJids.length === 0 || messageTypes.length === 0) return []
    const result = await pool.query<{
        group_jid: string
        missing_count: number
        oldest_timestamp: string
        newest_timestamp: string
        newest_message_id: string
        newest_sender_jid: string | null
    }>(
        `WITH missing AS (
            SELECT group_jid, message_id, sender_jid, timestamp
            FROM messages
            WHERE group_jid = ANY($1::text[])
              AND media_path IS NULL
              AND is_deleted = FALSE
              AND timestamp IS NOT NULL
              AND message_type = ANY($2::text[])
        ),
        spans AS (
            SELECT
                group_jid,
                COUNT(*)::int AS missing_count,
                MIN(timestamp) AS oldest,
                MAX(timestamp) AS newest
            FROM missing
            GROUP BY group_jid
        )
        SELECT
            s.group_jid,
            s.missing_count,
            EXTRACT(EPOCH FROM s.oldest)::bigint::text AS oldest_timestamp,
            EXTRACT(EPOCH FROM s.newest)::bigint::text AS newest_timestamp,
            n.message_id AS newest_message_id,
            n.sender_jid AS newest_sender_jid
        FROM spans s
        JOIN LATERAL (
            SELECT message_id, sender_jid
            FROM missing m
            WHERE m.group_jid = s.group_jid AND m.timestamp = s.newest
            ORDER BY m.message_id DESC
            LIMIT 1
        ) n ON TRUE`,
        [groupJids, messageTypes]
    )
    return result.rows.flatMap((row) => {
        const oldestTimestamp = Number(row.oldest_timestamp)
        const newestTimestamp = Number(row.newest_timestamp)
        if (!Number.isFinite(oldestTimestamp) || !Number.isFinite(newestTimestamp)) return []
        return [
            {
                groupJid: row.group_jid,
                missingCount: Number(row.missing_count),
                oldestTimestamp,
                newestTimestamp,
                newestMessageId: row.newest_message_id,
                newestSenderJid: row.newest_sender_jid,
            },
        ]
    })
}

const DOWNLOADABLE_MEDIA_TYPES = [
    'imageMessage',
    'videoMessage',
    'ptvMessage',
    'documentMessage',
    'audioMessage',
]

const RETRYABLE_MEDIA_TYPES = [...DOWNLOADABLE_MEDIA_TYPES, 'stickerMessage']

export type MediaDownloadGap = {
    messageId: string
    groupJid: string
    groupName: string
    messageType: string
    timestamp: number
    givenUp: boolean
}

export type MediaDownloadStatus = {
    missing: number
    givenUp: number
    gaps: MediaDownloadGap[]
}

/** Saved media rows that still have no file. Stickers are not downloaded. */
export async function getMediaDownloadStatus(exhaustedIds: string[]): Promise<MediaDownloadStatus> {
    const counts = await pool.query<{ missing: number; given_up: number }>(
        `SELECT
            COUNT(*)::int AS missing,
            COUNT(*) FILTER (WHERE message_id = ANY($2::text[]))::int AS given_up
         FROM messages
         WHERE media_path IS NULL
           AND is_deleted = FALSE
           AND timestamp IS NOT NULL
           AND message_type = ANY($1::text[])`,
        [DOWNLOADABLE_MEDIA_TYPES, exhaustedIds]
    )
    const missing = Number(counts.rows[0]?.missing ?? 0)
    const givenUp = Number(counts.rows[0]?.given_up ?? 0)
    if (!Number.isFinite(missing) || !Number.isFinite(givenUp)) {
        throw new Error('media download status counts were not numbers')
    }
    if (missing === 0) return { missing: 0, givenUp: 0, gaps: [] }
    const gaps = await pool.query<{
        message_id: string
        group_jid: string
        group_name: string | null
        message_type: string
        timestamp: string | null
        given_up: boolean
    }>(
        `SELECT
            m.message_id,
            m.group_jid,
            g.name AS group_name,
            m.message_type,
            EXTRACT(EPOCH FROM m.timestamp)::bigint::text AS timestamp,
            m.message_id = ANY($2::text[]) AS given_up
         FROM messages m
         LEFT JOIN groups g ON g.jid = m.group_jid
         WHERE m.media_path IS NULL
           AND m.is_deleted = FALSE
           AND m.timestamp IS NOT NULL
           AND m.message_type = ANY($1::text[])
         ORDER BY m.timestamp DESC, m.message_id DESC
         LIMIT 8`,
        [DOWNLOADABLE_MEDIA_TYPES, exhaustedIds]
    )
    return {
        missing,
        givenUp,
        gaps: gaps.rows.flatMap((row) => {
            const timestamp = Number(row.timestamp)
            if (!Number.isFinite(timestamp)) return []
            return [
                {
                    messageId: row.message_id,
                    groupJid: row.group_jid,
                    groupName: row.group_name?.trim() || row.group_jid,
                    messageType: row.message_type,
                    timestamp,
                    givenUp: row.given_up,
                },
            ]
        }),
    }
}

/** Saved media rows that still have no file, including stickers. Deleted rows are left out. */
export async function listMediaRetryTargets(messageIds: string[]): Promise<MissingMediaMessage[]> {
    const ids = [...new Set(messageIds.filter(Boolean))]
    if (ids.length === 0) return []
    const result = await pool.query<{
        group_jid: string
        message_id: string
        sender_jid: string | null
        timestamp: string | null
    }>(
        `SELECT
            group_jid,
            message_id,
            sender_jid,
            EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE message_id = ANY($1::text[])
           AND media_path IS NULL
           AND is_deleted = FALSE
           AND timestamp IS NOT NULL
           AND message_type = ANY($2::text[])`,
        [ids, RETRYABLE_MEDIA_TYPES]
    )
    return result.rows.flatMap((row) => {
        const timestamp = Number(row.timestamp)
        if (!Number.isFinite(timestamp)) return []
        return [
            {
                groupJid: row.group_jid,
                messageId: row.message_id,
                senderJid: row.sender_jid,
                timestamp,
            },
        ]
    })
}

/** Latest stored message strictly older than `timestampSeconds`. */
export async function getLatestGroupMessageBefore(
    groupJid: string,
    timestampSeconds: number
): Promise<LatestGroupMessage | undefined> {
    const result = await pool.query<{
        message_id: string
        sender_jid: string | null
        timestamp: string | null
    }>(
        `SELECT
            message_id,
            sender_jid,
            EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE group_jid = $1
           AND timestamp IS NOT NULL
           AND timestamp < to_timestamp($2)
         ORDER BY timestamp DESC, message_id DESC
         LIMIT 1`,
        [groupJid, timestampSeconds]
    )
    const row = result.rows[0]
    if (!row?.timestamp) return undefined
    const timestamp = Number(row.timestamp)
    if (!Number.isFinite(timestamp)) return undefined
    return {
        messageId: row.message_id,
        senderJid: row.sender_jid,
        timestamp,
    }
}

/**
 * Older side of the earliest large gap on the HKT day of the newest stored
 * message, including the last message before that day.
 *
 * `verifiedSeconds` limits the scan to messages at or after an anchor that
 * was already walked. `0` scans the current day plus the message before it,
 * which is the overnight gap where the oldest messages of the day sit.
 */
export async function currentDayGapStop(
    groupJid: string,
    verifiedSeconds: number,
    minGapSeconds: number
): Promise<number | undefined> {
    const verified = Number.isFinite(verifiedSeconds) && verifiedSeconds > 0 ? verifiedSeconds : 0
    const result = await pool.query<{ stop_at: string | null }>(
        `WITH newest AS (
            SELECT MAX(timestamp) AS latest_ts
            FROM messages
            WHERE group_jid = $1 AND timestamp IS NOT NULL
        ),
        day_start AS (
            SELECT (date_trunc('day', latest_ts AT TIME ZONE 'Asia/Hong_Kong')
                    AT TIME ZONE 'Asia/Hong_Kong') AS start_ts
            FROM newest
            WHERE latest_ts IS NOT NULL
        ),
        scoped AS (
            SELECT timestamp AS ts
            FROM messages
            WHERE group_jid = $1
              AND timestamp IS NOT NULL
              AND (
                ($2::float8 > 0 AND timestamp >= to_timestamp($2::float8))
                OR ($2::float8 <= 0 AND timestamp >= (SELECT start_ts FROM day_start))
              )
            UNION ALL
            SELECT timestamp
            FROM messages
            WHERE $2::float8 <= 0
              AND group_jid = $1
              AND timestamp IS NOT NULL
              AND timestamp = (
                SELECT MAX(timestamp)
                FROM messages
                WHERE group_jid = $1
                  AND timestamp IS NOT NULL
                  AND timestamp < (SELECT start_ts FROM day_start)
              )
        ),
        pairs AS (
            SELECT EXTRACT(EPOCH FROM ts) AS epoch,
                   EXTRACT(EPOCH FROM LEAD(ts) OVER (ORDER BY ts DESC)) AS older_epoch
            FROM scoped
        )
        SELECT MIN(older_epoch)::text AS stop_at
        FROM pairs
        WHERE older_epoch IS NOT NULL
          AND epoch - older_epoch >= $3`,
        [groupJid, verified, minGapSeconds]
    )
    const raw = result.rows[0]?.stop_at
    if (raw == null) return undefined
    const stopAt = Number(raw)
    return Number.isFinite(stopAt) ? stopAt : undefined
}

/** Earliest stored message strictly newer than `timestampSeconds`. */
export async function getGroupMessageAfter(
    groupJid: string,
    timestampSeconds: number
): Promise<LatestGroupMessage | undefined> {
    const result = await pool.query<{
        message_id: string
        sender_jid: string | null
        timestamp: string | null
    }>(
        `SELECT
            message_id,
            sender_jid,
            EXTRACT(EPOCH FROM timestamp)::bigint::text AS timestamp
         FROM messages
         WHERE group_jid = $1
           AND timestamp IS NOT NULL
           AND timestamp > to_timestamp($2)
         ORDER BY timestamp ASC, message_id ASC
         LIMIT 1`,
        [groupJid, timestampSeconds]
    )
    const row = result.rows[0]
    if (!row?.timestamp) return undefined
    const timestamp = Number(row.timestamp)
    if (!Number.isFinite(timestamp)) return undefined
    return {
        messageId: row.message_id,
        senderJid: row.sender_jid,
        timestamp,
    }
}
export async function getMessageSecret(messageId: string): Promise<string | undefined> {
    const result = await pool.query<{ message_secret: string | null }>(
        'SELECT message_secret FROM messages WHERE message_id = $1',
        [messageId]
    )
    return result.rows[0]?.message_secret ?? undefined
}

export type MessageEditTarget = {
    messageId: string
    senderJid: string | null
    messageSecret: string | null
}

export async function getMessageEditTarget(messageId: string): Promise<MessageEditTarget | undefined> {
    const result = await pool.query<{
        sender_jid: string | null
        message_secret: string | null
    }>(
        'SELECT sender_jid, message_secret FROM messages WHERE message_id = $1',
        [messageId]
    )
    const row = result.rows[0]
    if (!row) return undefined
    return {
        messageId,
        senderJid: row.sender_jid,
        messageSecret: row.message_secret,
    }
}

export async function fillMessageSecretIfMissing(
    messageId: string,
    messageSecret: string
): Promise<boolean> {
    const result = await pool.query(
        `UPDATE messages
         SET message_secret = $1
         WHERE message_id = $2
           AND (message_secret IS NULL OR message_secret = '')`,
        [messageSecret, messageId]
    )
    return (result.rowCount ?? 0) > 0
}

export async function markMessageEdited(
    messageId: string,
    textContent: string
): Promise<'applied' | 'unchanged' | 'missing'> {
    const result = await pool.query<{ found: boolean; changed: boolean }>(
        `WITH target AS (
            SELECT message_id FROM messages WHERE message_id = $2
         ),
         updated AS (
            UPDATE messages
            SET text_content = $1, is_edited = TRUE
            WHERE message_id = $2
              AND text_content IS DISTINCT FROM $1
            RETURNING message_id
         )
         SELECT
            EXISTS (SELECT 1 FROM target) AS found,
            EXISTS (SELECT 1 FROM updated) AS changed`,
        [textContent, messageId]
    )
    const row = result.rows[0]
    if (!row?.found) return 'missing'
    return row.changed ? 'applied' : 'unchanged'
}

export async function markMessagesDeleted(
    messageIds: string[]
): Promise<Array<{ messageId: string; mediaPath: string | null }>> {
    if (messageIds.length === 0) return []
    const result = await pool.query<{ message_id: string; media_path: string | null }>(
        `UPDATE messages SET is_deleted = TRUE
         WHERE message_id = ANY($1::text[])
         RETURNING message_id, media_path`,
        [messageIds]
    )
    return result.rows.map((row) => ({
        messageId: row.message_id,
        mediaPath: row.media_path,
    }))
}
