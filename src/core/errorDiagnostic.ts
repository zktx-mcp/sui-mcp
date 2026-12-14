// Exception text is not a safe public or log value: SDK, SQLite and server
// errors can carry endpoint values, paths, payload fragments or private input,
// and a key-name check cannot tell. Logs and generic failures keep only the
// error's class and a symbolic code, which are enough to tell failure kinds
// apart without repeating any value the error carried.
export type SafeErrorDiagnostic = { errorClass: string; code?: string | number };

const SAFE_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

export function safeErrorDiagnostic(error: unknown): SafeErrorDiagnostic {
  const constructorName = error instanceof Error ? error.constructor?.name : undefined;
  const errorClass = error instanceof Error ? constructorName && SAFE_CLASS.test(constructorName) ? constructorName : "Error"
    : error === null ? "null" : typeof error;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const safeCode = typeof code === "string" && SAFE_CODE.test(code) ? code
    : typeof code === "number" && Number.isSafeInteger(code) ? code : undefined;
  return { errorClass, ...(safeCode !== undefined ? { code: safeCode } : {}) };
}
