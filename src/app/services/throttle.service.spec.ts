import { TestBed } from '@angular/core/testing';
import { ThrottleService } from './throttle.service';

describe('ThrottleService', () => {
    let service: ThrottleService;

    beforeEach(() => {
        TestBed.configureTestingModule({ providers: [ThrottleService] });
        service = TestBed.inject(ThrottleService);
        jasmine.clock().install();
        jasmine.clock().mockDate(new Date(10000));
    });

    afterEach(() => jasmine.clock().uninstall());

    it('should be created', () => {
        expect(service).toBeTruthy();
    });

    // ── getQueueId ───────────────────────────────────────────────────────────

    describe('getQueueId()', () => {
        it('returns 0 initially', () => {
            expect(service.getQueueId()).toBe(0);
        });

        it('reflects each call to clearQueuedRequests()', () => {
            service.clearQueuedRequests();
            service.clearQueuedRequests();
            expect(service.getQueueId()).toBe(2);
        });
    });

    // ── clearQueuedRequests ──────────────────────────────────────────────────

    describe('clearQueuedRequests()', () => {
        it('increments the queue ID', () => {
            service.clearQueuedRequests();
            expect(service.getQueueId()).toBe(1);
        });

        it('resets the slot schedule so a full burst is available again', () => {
            for (let i = 0; i < 5; i++) service.reserveSlot();
            service.clearQueuedRequests();
            const delays = [0, 1, 2, 3, 4].map(() => service.reserveSlot());
            expect(delays).toEqual([0, 0, 0, 0, 0]);
        });
    });

    // ── reserveSlot ──────────────────────────────────────────────────────────

    describe('reserveSlot()', () => {
        it('returns 0 for the first call', () => {
            expect(service.reserveSlot()).toBe(0);
        });

        it('allows a burst of 5 simultaneous requests with no delay', () => {
            const delays = [0, 1, 2, 3, 4].map(() => service.reserveSlot());
            expect(delays).toEqual([0, 0, 0, 0, 0]);
        });

        it('throttles the 6th concurrent call to 1000ms', () => {
            for (let i = 0; i < 5; i++) service.reserveSlot();
            expect(service.reserveSlot()).toBe(1000);
        });

        it('staggers requests beyond the burst by 1000ms each', () => {
            for (let i = 0; i < 5; i++) service.reserveSlot();
            expect(service.reserveSlot()).toBe(1000);
            expect(service.reserveSlot()).toBe(2000);
            expect(service.reserveSlot()).toBe(3000);
        });

        it('returns 0 again after enough idle time', () => {
            service.reserveSlot();
            jasmine.clock().tick(1500);
            expect(service.reserveSlot()).toBe(0);
        });

        it('restores a full burst after 5 seconds of idle time', () => {
            for (let i = 0; i < 5; i++) service.reserveSlot();
            jasmine.clock().tick(5000);
            const delays = [0, 1, 2, 3, 4].map(() => service.reserveSlot());
            expect(delays).toEqual([0, 0, 0, 0, 0]);
        });

        it('partially restores burst proportional to idle time', () => {
            for (let i = 0; i < 5; i++) service.reserveSlot();
            jasmine.clock().tick(2000); // 2 tokens refilled
            expect(service.reserveSlot()).toBe(0);  // token 1
            expect(service.reserveSlot()).toBe(0);  // token 2
            expect(service.reserveSlot()).toBe(1000); // back to sustained rate
        });
    });
});
