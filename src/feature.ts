import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { currentTrace } from './trace-context';

const FEATURE_KEY = 'featuretrace:feature';

/** Names the product feature a route serves; every log line it emits is tagged with it. */
export const Feature = (name: string) => SetMetadata(FEATURE_KEY, name);

/**
 * Applies @Feature to the request's trace, unless the caller already named the
 * feature via x-feature (so a whole create-user flow keeps one feature name
 * across services).
 */
@Injectable()
export class FeatureInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const trace = currentTrace();
    if (trace && !trace.feature) {
      trace.feature = this.reflector.getAllAndOverride<string | undefined>(FEATURE_KEY, [
        context.getHandler(),
        context.getClass(),
      ]);
    }
    return next.handle();
  }
}
