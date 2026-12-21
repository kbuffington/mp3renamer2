import {
    HttpErrorResponse,
    HttpEvent,
    HttpHandler,
    HttpInterceptor,
    HttpRequest,
    HttpResponse,
} from '@angular/common/http';
import { Injectable, OnDestroy } from '@angular/core';
import { firstValueFrom, from, Observable, of, Subscription } from 'rxjs';
import { filter, map, tap } from 'rxjs/operators';
import { CacheService } from './cache.service';
import { ConfigService, ConfigSettingsObject } from './config.service';
import { ThrottleService } from './throttle.service';

const MAX_RETRIES = 3;
const RETRY_BASE_MS = 2000; // 2s, 4s, 8s (+ jitter)
const MAX_RETRY_AFTER_MS = 30000;

@Injectable({ providedIn: 'root' })
export class CacheInterceptor implements HttpInterceptor, OnDestroy {
    private configSubscription: Subscription;
    private config: ConfigSettingsObject;
    private needsCharReplacing = false;

    constructor(private readonly cacheService: CacheService,
                private readonly configService: ConfigService,
                private throttleService: ThrottleService) {
        this.configSubscription = configService.getConfig().subscribe(config => {
            this.config = config;
            this.needsCharReplacing = config.replaceUnicodeApostrophe ||
                    config.replaceUnicodeEllipsis ||
                    config.replaceUnicodeQuotes;
        });
    }

    ngOnDestroy(): void {
        this.configSubscription.unsubscribe();
    }

    private sleep(t: number) {
        return new Promise(rs => setTimeout(rs, t));
    }

    /** Honors a Retry-After header (seconds) if present, otherwise exponential backoff with jitter. */
    private getRetryDelay(err: HttpErrorResponse, attempt: number): number {
        const retryAfter = parseInt(err.headers?.get('Retry-After') ?? '', 10);
        if (retryAfter > 0) {
            return Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS);
        }
        return RETRY_BASE_MS * 2 ** attempt + Math.floor(Math.random() * 500);
    }

    private replaceChars(response: HttpResponse<any>): HttpResponse<any> {
        if (!this.needsCharReplacing) {
            return response;
        }
        try {
            let body = JSON.stringify(response.body);
            if (this.config.replaceUnicodeApostrophe) {
                body = body.replace(/‘|’/g, '\'');
            }
            if (this.config.replaceUnicodeQuotes) {
                body = body.replace(/“|”|‟/g, '\\"');
            }
            if (this.config.replaceUnicodeEllipsis) {
                body = body.replace(/…/g, '...');
            }
            return new HttpResponse({ body: JSON.parse(body) });
        } catch (e) {
            console.warn('Error parsing response:', e);
            return response;
        }
    }

    intercept(req: HttpRequest<any>, next: HttpHandler): Observable<HttpEvent<any>> {
        if (req.method !== 'GET') {
            return next.handle(req);
        }
        const cachedResponse: HttpResponse<any> = this.cacheService.get(req);
        if (cachedResponse) {
            const response = new HttpResponse({ body: cachedResponse });
            return of(response);
        } else {
            const queueId = this.throttleService.getQueueId();
            const doRequest = async (req: HttpRequest<any>, queueId: number) => {
                for (let attempt = 0; ; attempt++) {
                    const delay = this.throttleService.reserveSlot();
                    if (delay > 0) {
                        console.log('throttling', delay);
                        await this.sleep(delay);
                    }
                    if (this.throttleService.getQueueId() !== queueId) {
                        this.throttleService.retryStatus$.next(null);
                        throw 'Canceled';
                    }
                    try {
                        const response = await firstValueFrom(
                            next.handle(req).pipe(
                                filter(event => event instanceof HttpResponse),
                                map(event => this.replaceChars(event as HttpResponse<any>)),
                                tap(response => this.cacheService.set(req, response.clone())),
                            ),
                        );
                        this.throttleService.retryStatus$.next(null);
                        return response;
                    } catch (err) {
                        // 503 = MusicBrainz is busy (rate limited or overloaded). Back off and retry.
                        if (err instanceof HttpErrorResponse && err.status === 503 && attempt < MAX_RETRIES) {
                            const retryDelay = this.getRetryDelay(err, attempt);
                            console.warn(`503 from server, retry ${attempt + 1}/${MAX_RETRIES} in ${retryDelay}ms`);
                            this.throttleService.backOff(retryDelay);
                            this.throttleService.retryStatus$.next({
                                attempt: attempt + 1,
                                maxRetries: MAX_RETRIES,
                                delayMs: retryDelay,
                            });
                            continue;
                        }
                        this.throttleService.retryStatus$.next(null);
                        throw err;
                    }
                }
            };
            return from(doRequest(req, queueId));
        }
    }
}
