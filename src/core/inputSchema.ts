/**
 * Converts a Zod schema to the JSON Schema that a tool lists as its input
 */

import {z} from 'zod';

export function toInputSchema(schema: z.ZodType): Record<string, unknown> {
    return z.toJSONSchema(schema, {
        target: 'draft-7',
        // The caller's side: a field with a default is optional
        io: 'input',
        override: ({zodSchema, jsonSchema}) => {
            if (zodSchema._zod.def.type === 'object') {
                jsonSchema.additionalProperties ??= false;
            }
        }
    });
}
