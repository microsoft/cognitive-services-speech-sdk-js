// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

export interface TimerRequest {
    id: number | null;
    method: "set" | "clear";
    params: {
        timerId: number;
        delay?: number;
        now?: number;
    };
}

export interface TimerProvider {
    setTimeout: (callback: () => void, delay: number, onError?: (error: Error) => void) => number;
    clearTimeout: (timerId: number) => void;
}

export class ControlledWorker {
    public static instances: ControlledWorker[] = [];
    public static onPost: (worker: ControlledWorker, message: TimerRequest) => void;
    public readonly messages: TimerRequest[] = [];
    public terminated: boolean = false;
    private readonly listeners: Map<string, ((event: Event) => void)[]> = new Map();

    public constructor(public readonly scriptUrl: string | URL) {
        ControlledWorker.instances.push(this);
    }

    public addEventListener(name: string, callback: (event: Event) => void): void {
        const listeners = this.listeners.get(name) || [];
        listeners.push(callback);
        this.listeners.set(name, listeners);
    }

    public removeEventListener(name: string, callback: (event: Event) => void): void {
        this.listeners.set(name, (this.listeners.get(name) || []).filter(
            (listener: (event: Event) => void): boolean => listener !== callback));
    }

    public postMessage(message: TimerRequest): void {
        this.messages.push(message);
        ControlledWorker.onPost?.(this, message);
    }

    public terminate(): void {
        this.terminated = true;
    }

    public message(data: unknown): void {
        const event: Event = new Event("message");
        Object.defineProperty(event, "data", { value: data });
        this.dispatch("message", event);
    }

    public ready(version: number = 1): void {
        this.message({ method: "ready", version });
    }

    public call(timerId: number): void {
        this.message({ id: null, method: "call", params: { timerId } });
    }

    public acknowledgeClear(timerId: number): void {
        const request = this.messages.find(
            (message: TimerRequest): boolean => message.method === "clear" && message.params.timerId === timerId);
        if (!request) {
            throw new Error("No clear request exists for the timer");
        }
        this.message({ error: null, id: request.id });
    }

    public error(message: string, name: string = "error"): void {
        const event: Event = new Event(name, { cancelable: true });
        Object.defineProperty(event, "message", { value: message });
        this.dispatch(name, event);
    }

    private dispatch(name: string, event: Event): void {
        for (const listener of this.listeners.get(name) || []) {
            listener(event);
        }
    }
}

export const installControlledWorker = (): (() => void) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "Worker");
    ControlledWorker.instances = [];
    ControlledWorker.onPost = undefined;
    Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: ControlledWorker });
    return (): void => {
        if (original) {
            Object.defineProperty(globalThis, "Worker", original);
        } else {
            delete globalThis.Worker;
        }
    };
};
