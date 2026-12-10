import { z } from "zod";

const jsonValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.unknown()),
  z.record(z.string(), z.unknown()),
]);

export const deviceMeasurementSchema = z.object({
  capabilityCode: z.string().trim().min(1).max(50),

  instanceKey: z.string()
    .trim()
    .min(1)
    .max(80)
    .default("default"),

  value: jsonValueSchema,
}).strict();

const measuredAtSchema = z.string()
  .datetime({ offset: true })
  .optional();

const telemetryMeasurementsSchema = z.array(
  deviceMeasurementSchema,
).min(1).max(100);

const deviceTelemetryV1Schema = z.object({
  protocolVersion: z.literal(1),
  deviceId: z.string().uuid(),
  measuredAt: measuredAtSchema,
  measurements: telemetryMeasurementsSchema,
}).strict();

const deviceTelemetryV2Schema = z.object({
  protocolVersion: z.literal(2),
  messageId: z.string().uuid(),
  deviceId: z.string().uuid(),
  measuredAt: measuredAtSchema,
  measurements: telemetryMeasurementsSchema,
}).strict();

export const deviceTelemetryMessageSchema = z.discriminatedUnion(
  "protocolVersion",
  [
    deviceTelemetryV1Schema,
    deviceTelemetryV2Schema,
  ],
);

export const deviceCommandMessageSchema = z.object({
  protocolVersion: z.literal(1),
  commandId: z.string().uuid(),
  commandType: z.string().trim().min(1).max(80),
  value: jsonValueSchema,
}).strict();

export type DeviceMeasurementMessage =
  z.infer<typeof deviceMeasurementSchema>;

export type DeviceTelemetryMessage =
  z.infer<typeof deviceTelemetryMessageSchema>;

export type DeviceCommandMessage =
  z.infer<typeof deviceCommandMessageSchema>;


export const deviceCommandResultSchema = z.object({
  protocolVersion: z.literal(1),
  commandId: z.string().uuid(),
  deviceId: z.string().uuid(),
  status: z.enum(["ACKNOWLEDGED", "FAILED"]),
  capabilityCode: z.string().trim().min(1).max(50).nullable(),
  reportedValue: jsonValueSchema,
  errorCode: z.string().trim().min(1).max(80).nullable(),
  completedAt: z.string().datetime({ offset: true }),
}).strict().superRefine((result, context) => {
  if (
    result.status === "ACKNOWLEDGED" &&
    result.errorCode !== null
  ) {
    context.addIssue({
      code: "custom",
      message: "An acknowledged command cannot contain an error code.",
      path: ["errorCode"],
    });
  }

  if (
    result.status === "FAILED" &&
    result.errorCode === null
  ) {
    context.addIssue({
      code: "custom",
      message: "A failed command must contain an error code.",
      path: ["errorCode"],
    });
  }
});

export type DeviceCommandResultMessage =
  z.infer<typeof deviceCommandResultSchema>;
