import {
  ArgumentsHost,
  BadRequestException,
  CallHandler,
  Catch,
  ExceptionFilter,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
  NestMiddleware,
  SetMetadata,
  ValidationError,
  ValidationPipe,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { map, type Observable } from 'rxjs';
import { isBaseResponse } from './base-response.js';
import { InvalidOperationError, RequestValidationError, TransactionPinError } from './errors.js';
import { runWithRequestContext } from './request-context.js';

const lowerFirst = (key: string): string => (key.length === 0 ? key : key[0]!.toLowerCase() + key.slice(1));

/**
 * ASP.NET bound JSON and query strings case-insensitively, so a client sending `Email` or
 * `TransactionPin` was understood. Lower-casing the first letter of each top-level key gives
 * the camelCase DTOs here the same tolerance.
 */
export function normaliseKeys(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[lowerFirst(key)] = inner;
  }
  return out;
}

/**
 * Opens the request's async context (the IHttpContextAccessor equivalent) and normalises
 * incoming keys. Runs before everything else.
 */
@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: Request, _res: Response, next: NextFunction): void {
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      req.body = normaliseKeys(req.body);
    }

    // Express 5 exposes req.query as a getter, so it is replaced rather than assigned.
    Object.defineProperty(req, 'query', { value: normaliseKeys(req.query), writable: true, configurable: true });

    const header = req.headers['x-correlation-id'];
    const correlationId = (Array.isArray(header) ? header[0] : header) || randomUUID();

    runWithRequestContext({ req, correlationId }, () => next());
  }
}

export const RAW_RESPONSE = 'eloans:raw-response';

/**
 * Opts an action out of the envelope status mapping, for endpoints that choose their own
 * status codes (webhooks) or answer with HTML (the verification link).
 */
export const RawResponse = (): MethodDecorator => SetMetadata(RAW_RESPONSE, true);

/** `success ? Ok(response) : BadRequest(response)`, applied once rather than in every action. */
@Injectable()
export class EnvelopeStatusInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const raw = this.reflector.getAllAndOverride<boolean>(RAW_RESPONSE, [context.getHandler(), context.getClass()]);

    return next.handle().pipe(
      map((body) => {
        if (!raw && isBaseResponse(body)) {
          context.switchToHttp().getResponse<Response>().status(body.success ? 200 : 400);
        }
        return body;
      }),
    );
  }
}

/**
 * The port of ExceptionHandlerMiddleware. Same status codes, same body shape - including the
 * PascalCase ResponseCode / ResponseDescription the C# serializer produced, since the client
 * switches on `data.ResponseCode` to route to the PIN set-up screen.
 */
@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionHandler');

  catch(exception: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();

    if (exception instanceof TransactionPinError) {
      // Warning, not error: a wrong PIN is a user event, not a fault.
      this.logger.warn(`Transaction PIN refused: ${exception.result}`);
      this.send(res, 403, exception.message, exception.result, exception.message);
      return;
    }

    if (exception instanceof InvalidOperationError) {
      this.logger.error(exception.message, exception.stack);
      this.send(res, 403, exception.message, '403', exception.message);
      return;
    }

    if (exception instanceof RequestValidationError) {
      this.logger.error(exception.message);
      this.send(res, 400, exception.message, '400', exception.errors.map((e) => e.message).join('; '));
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      if (status >= 500) this.logger.error(exception.message, exception.stack);
      res.status(status).json(exception.getResponse());
      return;
    }

    const error = exception instanceof Error ? exception : new Error(String(exception));
    this.logger.error(`An unhandled exception occurred. ${error.message}`, error.stack);
    this.send(res, 500, 'an error while processing', 'InternalServerError', error.message);
  }

  private send(res: Response, status: number, message: string, code: string, description: string): void {
    if (res.headersSent) return;
    res.status(status).json({
      success: false,
      message,
      data: { ResponseCode: code, ResponseDescription: description },
    });
  }
}

/**
 * FluentValidation reported properties in PascalCase and a property's rules in the order they
 * were declared. Decorators register bottom-up, so the constraints are reversed back into
 * declaration order.
 */
function flatten(errors: ValidationError[], parent = ''): { property: string; message: string }[] {
  return errors.flatMap((error) => {
    const name = error.property.charAt(0).toUpperCase() + error.property.slice(1);
    const property = parent ? `${parent}.${name}` : name;
    const own = Object.values(error.constraints ?? {})
      .reverse()
      .map((message) => ({ property, message }));
    return [...own, ...flatten(error.children ?? [], property)];
  });
}

/**
 * class-validator in the role FluentValidation played: failures become a
 * RequestValidationError, answered as 400 with every message joined.
 */
export function createValidationPipe(): ValidationPipe {
  return new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidUnknownValues: false,
    validateCustomDecorators: false,
    exceptionFactory: (errors) => new RequestValidationError(flatten(errors)),
  });
}

/** Thrown for a malformed path or query value, as ASP.NET's model binding answered 400. */
export function badRequest(message: string): BadRequestException {
  return new BadRequestException({ success: false, message });
}
