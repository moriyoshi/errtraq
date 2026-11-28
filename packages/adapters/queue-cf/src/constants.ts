/**
 * Cloudflare Queues limits (https://developers.cloudflare.com/queues/platform/limits/, checked
 * 2026-11-28). A "KB" there is 1000 bytes and every message carries about 100 bytes of internal
 * metadata that counts toward its limit.
 */
export const CF_MESSAGE_LIMIT_BYTES = 128_000;
export const CF_METADATA_BYTES = 100;
/** The largest encoded envelope (body plus topic and key) that fits one message. */
export const CF_QUEUE_MAX_BYTES = CF_MESSAGE_LIMIT_BYTES - CF_METADATA_BYTES;
/** `sendBatch`: at most 100 messages and 256 KB in total. */
export const CF_SEND_BATCH_MESSAGES = 100;
export const CF_SEND_BATCH_BYTES = 256_000;
/** Send and retry delay: up to 24 hours. */
export const CF_MAX_DELAY_SEC = 86_400;

/**
 * Message retention of the main Cloudflare queues: the `cloudflare/queues` module sets none, so
 * the service default of 4 days applies (configurable from 60 seconds to 14 days):
 * https://developers.cloudflare.com/queues/platform/limits/ (message retention).
 * A message not delivered within this period is deleted.
 */
export const CF_QUEUE_MAIN_RETENTION_SEC = 345600;
