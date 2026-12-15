// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

type TWorkerMessage = ICallNotification | IClearResponse | IErrorNotification | IErrorResponse | IReadyNotification;

interface IReadyNotification {
    method: "ready";
    version: number;
}

interface IClearResponse {
    error: null;
    id: number;
}

interface IErrorNotification {
    error: {
        message: string;
    };
    id: null;
    result: null;
}

interface IErrorResponse {
    error: {
        message: string;
    };
    id: number;
    result: null;
}

interface ICallNotification {
    id: null;
    method: "call";
    params: {
        timerId: number;
    };
}

interface ISetNotification {
    id: null;
    method: "set";
    params: {
        delay: number;
        now: number;
        timerId: number;
    };
}

interface IClearRequest {
    id: number;
    method: "clear";
    params: {
        timerId: number;
    };
}

interface IWorkerEvent extends Event {
    data: TWorkerMessage;
}

interface IWorkerTimers {
    clearTimeout: (timerId: number) => void;
    setTimeout: (func: () => any, delay: number, onError?: (error: Error) => void) => number;
}

declare type Func = () => any;

export class Timeout {

    private static workerTimers: null | IWorkerTimers = null;
    private static externalWorkerTimers: Map<string, IWorkerTimers> = new Map();

    public static clearTimeout: IWorkerTimers["clearTimeout"] = (timerId: number): void => Timeout.timers().clearTimeout(timerId);

    public static setTimeout: IWorkerTimers["setTimeout"] = (func: () => any, delay: number, onError?: (error: Error) => void): number =>
        Timeout.timers().setTimeout(func, delay, onError);

    public static forScriptUrl(scriptUrl: string): IWorkerTimers {
        if (!scriptUrl) {
            return { clearTimeout: Timeout.clearTimeout, setTimeout: Timeout.setTimeout };
        }

        const baseUrl: string = typeof document !== "undefined" ? document.baseURI :
            typeof location !== "undefined" ? location.href : undefined;
        const resolvedUrl: string = new URL(scriptUrl, baseUrl).href;
        const timers = (): IWorkerTimers => {
            let current: IWorkerTimers = Timeout.externalWorkerTimers.get(resolvedUrl);
            if (!current) {
                current = Timeout.load(resolvedUrl, (failed: IWorkerTimers): void => {
                    if (Timeout.externalWorkerTimers.get(resolvedUrl) === failed) {
                        Timeout.externalWorkerTimers.delete(resolvedUrl);
                    }
                });
                Timeout.externalWorkerTimers.set(resolvedUrl, current);
            }
            return current;
        };

        return {
            clearTimeout: (timerId: number): void => Timeout.externalWorkerTimers.get(resolvedUrl)?.clearTimeout(timerId),
            setTimeout: (func: Func, delay: number, onError?: (error: Error) => void): number =>
                timers().setTimeout(func, delay, onError),
        };
    }

    public static load(scriptUrl: string = "", onRetire?: (timers: IWorkerTimers) => void): IWorkerTimers {
        // Prefilling the Maps with a function indexed by zero is necessary to be compliant with the specification.
        const scheduledTimeoutFunctions: Map<number, number | Func> = new Map([[0, (): void => { }]]); // eslint-disable-line @typescript-eslint/no-empty-function
        const unhandledRequests: Map<number, number> = new Map();
        const errorCallbacks: Map<number, (error: Error) => void> = new Map();
        let failure: Error;
        let ready: boolean = !scriptUrl;
        let startupTimeout: ReturnType<typeof globalThis.setTimeout>;

        // eslint-disable-next-line
        const workerScript = `!function(e){var t={};function n(r){if(t[r])return t[r].exports;var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),o.l=!0,o.exports}n.m=e,n.c=t,n.d=function(e,t,r){n.o(e,t)||Object.defineProperty(e,t,{enumerable:!0,get:r})},n.r=function(e){"undefined"!=typeof Symbol&&Symbol.toStringTag&&Object.defineProperty(e,Symbol.toStringTag,{value:"Module"}),Object.defineProperty(e,"__esModule",{value:!0})},n.t=function(e,t){if(1&t&&(e=n(e)),8&t)return e;if(4&t&&"object"==typeof e&&e&&e.__esModule)return e;var r=Object.create(null);if(n.r(r),Object.defineProperty(r,"default",{enumerable:!0,value:e}),2&t&&"string"!=typeof e)for(var o in e)n.d(r,o,function(t){return e[t]}.bind(null,o));return r},n.n=function(e){var t=e&&e.__esModule?function(){return e.default}:function(){return e};return n.d(t,"a",t),t},n.o=function(e,t){return Object.prototype.hasOwnProperty.call(e,t)},n.p="",n(n.s=14)}([function(e,t,n){"use strict";n.d(t,"a",(function(){return i})),n.d(t,"b",(function(){return u})),n.d(t,"c",(function(){return a})),n.d(t,"d",(function(){return d}));const r=new Map,o=new Map,i=e=>{const t=r.get(e);if(void 0===t)throw new Error('There is no interval scheduled with the given id "'.concat(e,'".'));clearTimeout(t),r.delete(e)},u=e=>{const t=o.get(e);if(void 0===t)throw new Error('There is no timeout scheduled with the given id "'.concat(e,'".'));clearTimeout(t),o.delete(e)},f=(e,t)=>{let n,r;if("performance"in self){const o=performance.now();n=o,r=e-Math.max(0,o-t)}else n=Date.now(),r=e;return{expected:n+r,remainingDelay:r}},c=(e,t,n,r)=>{const o="performance"in self?performance.now():Date.now();o>n?postMessage({id:null,method:"call",params:{timerId:t}}):e.set(t,setTimeout(c,n-o,e,t,n))},a=(e,t,n)=>{const{expected:o,remainingDelay:i}=f(e,n);r.set(t,setTimeout(c,i,r,t,o))},d=(e,t,n)=>{const{expected:r,remainingDelay:i}=f(e,n);o.set(t,setTimeout(c,i,o,t,r))}},function(e,t,n){"use strict";n.r(t);var r=n(2);for(var o in r)"default"!==o&&function(e){n.d(t,e,(function(){return r[e]}))}(o);var i=n(3);for(var o in i)"default"!==o&&function(e){n.d(t,e,(function(){return i[e]}))}(o);var u=n(4);for(var o in u)"default"!==o&&function(e){n.d(t,e,(function(){return u[e]}))}(o);var f=n(5);for(var o in f)"default"!==o&&function(e){n.d(t,e,(function(){return f[e]}))}(o);var c=n(6);for(var o in c)"default"!==o&&function(e){n.d(t,e,(function(){return c[e]}))}(o);var a=n(7);for(var o in a)"default"!==o&&function(e){n.d(t,e,(function(){return a[e]}))}(o);var d=n(8);for(var o in d)"default"!==o&&function(e){n.d(t,e,(function(){return d[e]}))}(o);var s=n(9);for(var o in s)"default"!==o&&function(e){n.d(t,e,(function(){return s[e]}))}(o)},function(e,t){},function(e,t){},function(e,t){},function(e,t){},function(e,t){},function(e,t){},function(e,t){},function(e,t){},function(e,t,n){"use strict";n.r(t);var r=n(11);for(var o in r)"default"!==o&&function(e){n.d(t,e,(function(){return r[e]}))}(o);var i=n(12);for(var o in i)"default"!==o&&function(e){n.d(t,e,(function(){return i[e]}))}(o);var u=n(13);for(var o in u)"default"!==o&&function(e){n.d(t,e,(function(){return u[e]}))}(o)},function(e,t){},function(e,t){},function(e,t){},function(e,t,n){"use strict";n.r(t);var r=n(0),o=n(1);for(var i in o)"default"!==i&&function(e){n.d(t,e,(function(){return o[e]}))}(i);var u=n(10);for(var i in u)"default"!==i&&function(e){n.d(t,e,(function(){return u[e]}))}(i);addEventListener("message",({data:e})=>{try{if("clear"===e.method){const{id:t,params:{timerId:n}}=e;Object(r.b)(n),postMessage({error:null,id:t})}else{if("set"!==e.method)throw new Error('The given method "'.concat(e.method,'" is not supported'));{const{params:{delay:t,now:n,timerId:o}}=e;Object(r.d)(t,o,n)}}}catch(t){postMessage({error:{message:t.message},id:e.id,result:null})}})}]);`;
        const workerUrl = scriptUrl || "data:text/javascript;base64," + btoa(workerScript);
        const asError = (error: unknown): Error => {
            const message: string = typeof error === "string" ? error :
                typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ?
                    error.message : "The SDK timeout worker failed.";
            const description: string = "the SDK timeout worker script";
            return new Error(message.split(workerUrl).join(description).split(workerUrl.split("#")[0]).join(description));
        };
        let worker: Worker;
        try {
            worker = new Worker(workerUrl);
        } catch (error) {
            throw asError(error);
        }

        const clearStartupTimeout = (): void => {
            if (startupTimeout !== undefined) {
                globalThis.clearTimeout(startupTimeout);
                startupTimeout = undefined;
            }
        };
        const fail = (error: unknown): void => {
            if (failure) {
                return;
            }
            failure = asError(error);
            clearStartupTimeout();
            const pendingErrors: ((error: Error) => void)[] = [...errorCallbacks.values()];
            errorCallbacks.clear();
            scheduledTimeoutFunctions.clear();
            unhandledRequests.clear();
            worker.terminate();
            onRetire?.(timers);
            for (const onError of pendingErrors) {
                onError(failure);
            }
        };

        worker.addEventListener("error", (event: ErrorEvent): void => {
            event.preventDefault();
            fail(new Error(event.message || "The SDK timeout worker failed to load or run."));
        });
        worker.addEventListener("messageerror", (event: MessageEvent): void => {
            event.preventDefault();
            fail(new Error("The SDK timeout worker could not decode a message."));
        });
        worker.addEventListener("message", ({ data }: IWorkerEvent): void => {
            if (failure) {
                return;
            }
            let callback: Func;
            try {
                if (!data || typeof data !== "object") {
                    throw new Error("Invalid SDK timeout worker message.");
                }
                if (Timeout.isReadyNotification(data)) {
                    if (!scriptUrl || data.version !== 1) {
                        throw new Error("Incompatible SDK timeout worker script.");
                    }
                    ready = true;
                    clearStartupTimeout();
                } else if (!ready) {
                    throw new Error("The SDK timeout worker did not acknowledge readiness.");
                } else if (Timeout.isCallNotification(data)) {
                    const {
                        params: { timerId }
                    } = data;

                    const idOrFunc = scheduledTimeoutFunctions.get(timerId);

                    if (typeof idOrFunc === "number") {
                        const unhandledTimerId = unhandledRequests.get(idOrFunc);

                        if (unhandledTimerId !== timerId) {
                            throw new Error("The timer is in an undefined state.");
                        }
                    } else if (typeof idOrFunc === "function") {
                        scheduledTimeoutFunctions.delete(timerId);
                        errorCallbacks.delete(timerId);
                        callback = idOrFunc;
                    } else {
                        throw new Error("The timer is in an undefined state.");
                    }
                } else if (Timeout.isClearResponse(data)) {
                    const { id } = data;

                    const unhandledTimerId = unhandledRequests.get(id);

                    if (unhandledTimerId === undefined) {
                        throw new Error("The timer is in an undefined state.");
                    }

                    unhandledRequests.delete(id);
                    scheduledTimeoutFunctions.delete(unhandledTimerId);
                } else {
                    const message: string = (data as IErrorNotification).error?.message;
                    throw new Error(typeof message === "string" ? message : "Invalid SDK timeout worker message.");
                }
            } catch (error) {
                fail(error);
                return;
            }
            callback?.();
        });

        const clearTimeout = (timerId: number): void => {
            if (failure || typeof scheduledTimeoutFunctions.get(timerId) !== "function") {
                return;
            }
            const id = Math.random();

            unhandledRequests.set(id, timerId);
            scheduledTimeoutFunctions.set(timerId, id);
            errorCallbacks.delete(timerId);

            try {
                const request: IClearRequest = {
                    id,
                    method: "clear",
                    params: { timerId }
                };
                worker.postMessage(request);
            } catch (error) {
                fail(error);
                throw failure;
            }
        };

        const setTimeout = (func: Func, delay: number, onError?: (error: Error) => void): number => {
            if (failure) {
                throw failure;
            }
            const timerId = Math.random();

            scheduledTimeoutFunctions.set(timerId, func);
            if (onError) {
                errorCallbacks.set(timerId, onError);
            }

            try {
                const request: ISetNotification = {
                    id: null,
                    method: "set",
                    params: {
                        delay,
                        now: typeof performance !== "undefined" ? performance.now() : Date.now(),
                        timerId
                    }
                };
                worker.postMessage(request);
            } catch (error) {
                fail(error);
                throw failure;
            }

            return timerId;
        };

        const timers: IWorkerTimers = {
            clearTimeout,
            setTimeout
        };
        if (scriptUrl) {
            startupTimeout = globalThis.setTimeout((): void => {
                fail(new Error("The SDK timeout worker did not become ready within 10000 ms."));
            }, 10000);
        }
        return timers;
    }

    private static loadWorkerTimers(): () => IWorkerTimers {
        return (): IWorkerTimers => {
            if (Timeout.workerTimers !== null) {
                return Timeout.workerTimers;
            }

            Timeout.workerTimers = Timeout.load("", (failed: IWorkerTimers): void => {
                if (Timeout.workerTimers === failed) {
                    Timeout.workerTimers = null;
                }
            });

            return Timeout.workerTimers;
        };
    }

    public static timers: () => IWorkerTimers = Timeout.loadWorkerTimers();

    private static isCallNotification(message: TWorkerMessage): message is ICallNotification {
        const notification: ICallNotification = message as ICallNotification;
        return notification.method === "call" && typeof notification.params?.timerId === "number" &&
            Number.isFinite(notification.params.timerId);
    }

    private static isClearResponse(message: TWorkerMessage): message is IClearResponse {
        const response: IClearResponse = message as IClearResponse;
        return response.error === null && typeof response.id === "number" && Number.isFinite(response.id);
    }

    private static isReadyNotification(message: TWorkerMessage): message is IReadyNotification {
        return (message as IReadyNotification).method === "ready";
    }
}
