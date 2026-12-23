/**
 * Typed application error carrying an HTTP status code and optional JSON body.
 * Allows domain/service classes to stay completely decoupled from Express.
 */
export class AppError extends Error {
  public readonly statusCode: number;
  public readonly body?: Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    body?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.statusCode = statusCode;
    this.body = body;
  }
}
