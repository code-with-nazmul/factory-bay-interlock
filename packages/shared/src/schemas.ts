import { z } from 'zod';

export const directionSchema = z.enum(['NORTH', 'SOUTH', 'EAST', 'WEST']);
export const axisSchema = z.enum(['NS', 'EW']);
export const vehicleTypeSchema = z.enum([
  'EMERGENCY',
  'TRUCK',
  'FORKLIFT',
  'EMPLOYEE_VEHICLE',
]);
export const telemetryEventTypeSchema = z.enum([
  'VEHICLE_ARRIVED',
  'VEHICLE_CLEARED',
]);
export const junctionModeSchema = z.enum([
  'AUTOMATIC',
  'MANUAL',
  'EMERGENCY',
  'DEGRADED',
]);
export const signalColorSchema = z.enum(['RED', 'YELLOW', 'GREEN']);

export const signalsStateSchema = z.object({
  north: signalColorSchema,
  south: signalColorSchema,
  east: signalColorSchema,
  west: signalColorSchema,
});

export const telemetryEventSchema = z.object({
  event_id: z.string().trim().min(1).max(128),
  junction_id: z.string().trim().min(1).max(64),
  direction: directionSchema,
  vehicle_id: z.string().trim().min(1).max(64),
  vehicle_type: vehicleTypeSchema,
  event_type: telemetryEventTypeSchema,
  sequence_no: z.number().int().min(1),
  timestamp: z.union([
    z.string().datetime({ offset: true }),
    z.string().datetime(),
    z.number().int().positive(),
  ]),
});

export type TelemetryEventInput = z.infer<typeof telemetryEventSchema>;

export const createJunctionSchema = z.object({
  id: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9-]+$/, 'Junction id must contain lowercase letters, numbers, or hyphens'),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(300).optional(),
});

export type CreateJunctionInput = z.infer<typeof createJunctionSchema>;

export const operatorCommandSchema = z
  .object({
    command: z.enum([
      'MANUAL_GREEN_REQUEST',
      'RETURN_TO_AUTOMATIC',
      'RESET_FAIL_SAFE',
    ]),
    axis: axisSchema.optional(),
    direction: directionSchema.optional(),
    operator_id: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().max(240).optional(),
  })
  .superRefine((val, ctx) => {
    if (
      val.command === 'MANUAL_GREEN_REQUEST' &&
      val.axis === undefined &&
      val.direction === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'MANUAL_GREEN_REQUEST requires either axis (NS/EW) or direction',
        path: ['axis'],
      });
    }
  });

export type OperatorCommandInput = z.infer<typeof operatorCommandSchema>;

export const controllerAckSchema = z.object({
  junction_id: z.string().trim().min(1).max(64),
  command_id: z.string().trim().min(1).max(128).optional(),
  status: z.enum(['ACK', 'NACK', 'OFFLINE', 'ONLINE']),
  delay_ms: z.number().int().min(0).max(30_000).optional(),
  actual_signals: signalsStateSchema.optional(),
  reason: z.string().trim().max(240).optional(),
});

export type ControllerAckInput = z.infer<typeof controllerAckSchema>;

export const controllerSimModeSchema = z.object({
  junction_id: z.string().trim().min(1).max(64),
  sim_mode: z.enum(['AUTO_ACK', 'MANUAL_ACK']),
});

export type ControllerSimModeInput = z.infer<typeof controllerSimModeSchema>;

export const auditHistoryQuerySchema = z.object({
  event_type: z.string().trim().min(1).optional(),
  direction: directionSchema.optional(),
  mode: junctionModeSchema.optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export type AuditHistoryQuery = z.infer<typeof auditHistoryQuerySchema>;
