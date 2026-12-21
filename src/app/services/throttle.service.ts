import { Injectable } from '@angular/core';
import { BehaviorSubject } from 'rxjs';

const RATE_MS = 1000;
const BURST = 5;

export type RetryStatus = { attempt: number; maxRetries: number; delayMs: number } | null;

@Injectable({ providedIn: 'root' })
export class ThrottleService {
    private requestQueueID = 0;
    private nextSlotTime = 0;

    /** Non-null while a request is waiting to retry after the server reported it was busy. */
    public readonly retryStatus$ = new BehaviorSubject<RetryStatus>(null);

    constructor() {}

    /**
     * Pushes all future slots back so no requests are sent before `delayMs` has elapsed.
     * Used when the server signals that we're being rate limited.
     */
    public backOff(delayMs: number) {
        this.nextSlotTime = Math.max(this.nextSlotTime, Date.now() + delayMs);
    }

    public getQueueId(): number {
        return this.requestQueueID;
    }

    public clearQueuedRequests() {
        this.requestQueueID++;
        this.nextSlotTime = 0;
    }

    // Reserves the next available 1-second slot and returns the delay until it.
    // Slots are capped to at most (BURST-1) * RATE_MS in the past, so up to BURST
    // requests can fire immediately when tokens have accumulated, then 1/s thereafter.
    public reserveSlot(): number {
        const now = Date.now();
        this.nextSlotTime = Math.max(this.nextSlotTime, now - (BURST - 1) * RATE_MS);
        const delay = Math.max(0, this.nextSlotTime - now);
        this.nextSlotTime += RATE_MS;
        return delay;
    }
}
