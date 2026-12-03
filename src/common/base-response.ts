/**
 * The envelope every endpoint answers with, unchanged from the C# API:
 * `{ success, message, data }`. Controllers return it and the status interceptor turns
 * `success: false` into a 400, the way every action did `success ? Ok(r) : BadRequest(r)`.
 */
export interface BaseResponse<T = undefined> {
  success: boolean;
  message: string;
  data?: T | null;
}

export function ok<T>(message: string, data?: T): BaseResponse<T> {
  return data === undefined ? { success: true, message } : { success: true, message, data };
}

export function fail<T = never>(message: string): BaseResponse<T> {
  return { success: false, message };
}

export function isBaseResponse(value: unknown): value is BaseResponse<unknown> {
  return typeof value === 'object' && value !== null && typeof (value as { success?: unknown }).success === 'boolean';
}
