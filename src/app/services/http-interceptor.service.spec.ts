import { TestBed, fakeAsync, flushMicrotasks, tick } from '@angular/core/testing';
import {
    HTTP_INTERCEPTORS,
    HttpClient,
    provideHttpClient,
    withInterceptorsFromDi,
} from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { BehaviorSubject } from 'rxjs';
import { CacheInterceptor } from './http-interceptor.service';
import { CacheService } from './cache.service';
import { ConfigService } from './config.service';
import { ThrottleService } from './throttle.service';

const URL = 'https://musicbrainz.org/ws/2/release/?query=artist:test';

describe('CacheInterceptor', () => {
    let http: HttpClient;
    let httpMock: HttpTestingController;
    let throttle: ThrottleService;
    let cache: jasmine.SpyObj<CacheService>;

    beforeEach(() => {
        cache = jasmine.createSpyObj('CacheService', ['get', 'set']);
        cache.get.and.returnValue(undefined);
        TestBed.configureTestingModule({
            providers: [
                { provide: CacheService, useValue: cache },
                {
                    provide: ConfigService,
                    useValue: { getConfig: () => new BehaviorSubject({}) },
                },
                { provide: HTTP_INTERCEPTORS, useClass: CacheInterceptor, multi: true },
                provideHttpClient(withInterceptorsFromDi()),
                provideHttpClientTesting(),
            ],
        });
        http = TestBed.inject(HttpClient);
        httpMock = TestBed.inject(HttpTestingController);
        throttle = TestBed.inject(ThrottleService);
        spyOn(Math, 'random').and.returnValue(0);
    });

    afterEach(() => httpMock.verify());

    const flush503 = () =>
        httpMock
            .expectOne(URL)
            .flush(
                { error: 'The MusicBrainz web server is currently busy.' },
                { status: 503, statusText: 'Service Unavailable' },
            );

    describe('503 retry', () => {
        it('retries after backoff and resolves when the server recovers', fakeAsync(() => {
            let result: any;
            http.get(URL).subscribe(r => (result = r));
            flushMicrotasks();
            flush503();
            flushMicrotasks();
            expect(throttle.retryStatus$.value).toEqual({ attempt: 1, maxRetries: 3, delayMs: 2000 });

            tick(1999);
            httpMock.expectNone(URL);
            tick(1);
            httpMock.expectOne(URL).flush({ releases: [] });
            flushMicrotasks();

            expect(result).toEqual({ releases: [] });
            expect(throttle.retryStatus$.value).toBeNull();
            expect(cache.set).toHaveBeenCalledTimes(1);
        }));

        it('honors a Retry-After header', fakeAsync(() => {
            http.get(URL).subscribe();
            flushMicrotasks();
            httpMock
                .expectOne(URL)
                .flush(null, { status: 503, statusText: 'busy', headers: { 'Retry-After': '5' } });
            flushMicrotasks();
            expect(throttle.retryStatus$.value?.delayMs).toBe(5000);
            tick(5000);
            httpMock.expectOne(URL).flush({});
            flushMicrotasks();
        }));

        it('gives up after 3 retries and surfaces the 503', fakeAsync(() => {
            let error: any;
            http.get(URL).subscribe({ error: e => (error = e) });
            flushMicrotasks();
            [2000, 4000, 8000].forEach(delay => {
                flush503();
                flushMicrotasks();
                tick(delay);
            });
            flush503();
            flushMicrotasks();

            expect(error.status).toBe(503);
            expect(throttle.retryStatus$.value).toBeNull();
            expect(cache.set).not.toHaveBeenCalled();
        }));

        it('does not retry other errors', fakeAsync(() => {
            let error: any;
            http.get(URL).subscribe({ error: e => (error = e) });
            flushMicrotasks();
            httpMock.expectOne(URL).flush(null, { status: 400, statusText: 'Bad Request' });
            flushMicrotasks();
            tick(10000);
            httpMock.expectNone(URL);
            expect(error.status).toBe(400);
        }));

        it('stops retrying when the queue is cleared by a newer search', fakeAsync(() => {
            let error: any;
            http.get(URL).subscribe({ error: e => (error = e) });
            flushMicrotasks();
            flush503();
            flushMicrotasks();
            throttle.clearQueuedRequests();
            tick(2000);
            httpMock.expectNone(URL);
            expect(error).toBe('Canceled');
        }));
    });
});
