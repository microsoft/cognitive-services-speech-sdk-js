// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

(function () {
    "use strict";

    const timers = new Map();
    const now = () => "performance" in self ? performance.now() : Date.now();

    addEventListener("message", ({ data }) => {
        try {
            if (!data || !data.params || !Number.isFinite(data.params.timerId)) {
                throw new Error("Invalid SDK timeout worker request.");
            }

            const { timerId } = data.params;
            if (data.method === "clear") {
                const timer = timers.get(timerId);
                if (timer !== undefined) {
                    clearTimeout(timer);
                    timers.delete(timerId);
                }
                postMessage({ error: null, id: data.id });
            } else if (data.method === "set") {
                const start = now();
                const remaining = "performance" in self ?
                    data.params.delay - Math.max(0, start - data.params.now) : data.params.delay;
                const expected = start + remaining;
                const deliver = () => {
                    const current = now();
                    if (current > expected) {
                        timers.delete(timerId);
                        postMessage({ id: null, method: "call", params: { timerId } });
                    } else {
                        timers.set(timerId, setTimeout(deliver, expected - current));
                    }
                };
                timers.set(timerId, setTimeout(deliver, remaining));
            } else {
                throw new Error("The given SDK timeout worker method is not supported.");
            }
        } catch (error) {
            postMessage({
                error: { message: error.message },
                id: data && typeof data.id === "number" ? data.id : null,
                result: null,
            });
        }
    });

    postMessage({ method: "ready", version: 1 });
}());
