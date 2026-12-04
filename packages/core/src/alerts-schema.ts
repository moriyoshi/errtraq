import { z } from "zod";
import {
  ALERT_CHANNEL_TYPES,
  ALERT_LAST_TRIGGERED_MODES,
  ALERT_LIMITS,
  type AlertsStackConfig,
  CHANNEL_NAME,
  hasControl,
} from "./alert-rules.js";

/*
 * The zod schema of the stack's `alerts` section. It lives apart from `alerts.ts` (the evaluator
 * and the message types) so that the zod-free `runtime` entry can export the evaluator and the
 * notifier to the function platforms.
 */
const SECRET_REF = z
  .string()
  .min(1)
  .max(512)
  .refine((value) => !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(value), {
    message:
      "must be a secret identifier, not a URL: the destination URL is a secret and is never written in the stack",
  })
  .refine((value) => !hasControl(value) && !/\s/.test(value), {
    message: "must not contain whitespace or control characters",
  });
const channelSchema = z
  .strictObject({
    type: z.enum(ALERT_CHANNEL_TYPES),
    urlRef: SECRET_REF,
    signingSecretRef: SECRET_REF.optional(),
  })
  .refine(
    (channel) =>
      channel.signingSecretRef === undefined || channel.type === "webhook",
    {
      path: ["signingSecretRef"],
      message: "Only a webhook channel can sign its body",
    },
  );
/** The stack's `alerts` section: at least one channel, names fixed, secret references only. */
export const alertsStackSchema: z.ZodType<AlertsStackConfig> = z.strictObject({
  channels: z
    .record(
      z.string().regex(CHANNEL_NAME, "Invalid channel name"),
      channelSchema,
    )
    .refine((channels) => Object.keys(channels).length >= 1, {
      message: "alerts needs at least one channel",
    })
    .refine(
      (channels) => Object.keys(channels).length <= ALERT_LIMITS.maxChannels,
      { message: `At most ${ALERT_LIMITS.maxChannels} channels` },
    ),
  lastTriggered: z.enum(ALERT_LAST_TRIGGERED_MODES).optional(),
});
