import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/client";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/client/validators/ajv";

/** After tools/list the SDK client requests a validator for every listed output
 * schema. This compiles each one with the SDK's Ajv provider when its tool first
 * returns structured output. Create one per client.
 */
export function onDemandOutputValidation(): jsonSchemaValidator {
  const provider = new AjvJsonSchemaValidator();
  return {
    getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
      let validate: JsonSchemaValidator<T> | undefined;
      return (input) => (validate ??= provider.getValidator<T>(schema))(input);
    }
  };
}
