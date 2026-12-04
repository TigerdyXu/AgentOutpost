/**
 * Outpost's tools as JSON, the same for every host that runs them (DSH's sessions, Claude Code over MCP): the JSON Schema of
 * their arguments and the plain JSON object of their answers.
 */
import { z } from 'zod'

/**
 * The JSON Schema the model sees for a tool's arguments. It describes what the tool accepts (`io: 'input'`): a field with a
 * default is optional, a `.nullish()` one may be null or left out. DSH does not check arguments against it (only `execute`
 * does, with readable errors); it only guides the model. It is copied to plain JSON: zod adds a hidden `~standard` key, and
 * DSH refuses such an object where it copies tool schemas losslessly (`tools.schemas()`, used by code-execution mode).
 */
export function toolParameters(schema: z.ZodType): Record<string, unknown> {
  return JSON.parse(JSON.stringify(z.toJSONSchema(schema, { io: 'input' }))) as Record<string, unknown>
}

/**
 * `value` as a plain JSON object: DSH refuses a tool value that does not survive JSON intact (an `undefined` property, a
 * `Date`, an object without the plain prototype), and checks it against the declared object schema.
 */
export function jsonObject(value: unknown): Record<string, unknown> {
  const json: unknown = value === undefined ? null : JSON.parse(JSON.stringify(value))
  return json !== null && typeof json === 'object' && !Array.isArray(json) ? json as Record<string, unknown> : { result: json }
}

