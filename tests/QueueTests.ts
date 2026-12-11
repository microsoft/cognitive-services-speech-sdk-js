// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { Deferred } from "../src/common/Promise";
import { Queue } from "../src/common/Queue";

const nextTurn = (): Promise<void> => new Promise<void>((resolve: () => void): void => {
    setTimeout(resolve, 0);
});

describe("Queue disposal", (): void => {
    test("delivers a fulfilled producer while active", async (): Promise<void> => {
        const queue = new Queue<number>();
        const producer = new Deferred<number>();
        queue.enqueueFromPromise(producer.promise);
        const received = queue.dequeue();
        producer.resolve(7);

        expect(await received).toBe(7);
        await queue.dispose();
    });

    test("disposes without waiting for a producer and ignores its late value", async (): Promise<void> => {
        const queue = new Queue<number>();
        const producer = new Deferred<number>();
        queue.enqueueFromPromise(producer.promise);
        const received = queue.dequeue();
        let disposed: boolean = false;
        const disposal = queue.dispose().then((): void => {
            disposed = true;
        });
        try {
            await nextTurn();
            expect(disposed).toBe(true);
            expect(await received).toBeUndefined();
        } finally {
            producer.resolve(7);
            await disposal;
        }
        await nextTurn();
    });

    test.each(["during", "after"] as const)("processes buffered and %s-disposal values once", async (timing: "during" | "after"): Promise<void> => {
        const queue = new Queue<number>();
        queue.enqueue(7);
        await nextTurn();
        const producer = new Deferred<number>();
        queue.enqueueFromPromise(producer.promise);
        const processed: number[] = [];
        if (timing === "during") {
            producer.resolve(9);
        }
        let disposed: boolean = false;
        const disposal = queue.drainAndDispose((item: number): void => {
            processed.push(item);
        }).then((): void => {
            disposed = true;
        });
        try {
            await nextTurn();
            expect(disposed).toBe(true);
            expect(processed).toEqual(timing === "during" ? [7, 9] : [7]);
            await queue.drainAndDispose((item: number): void => {
                processed.push(item * 100);
            });
        } finally {
            producer.resolve(9);
            await disposal;
            await nextTurn();
        }
        expect(processed).toEqual([7, 9]);
    });

    test("ignores producer rejection after disposal", async (): Promise<void> => {
        const queue = new Queue<number>();
        const producer = new Deferred<number>();
        const processed: number[] = [];
        queue.enqueueFromPromise(producer.promise);
        await queue.drainAndDispose((item: number): void => {
            processed.push(item);
        });
        producer.reject("controlled producer failure");
        await nextTurn();

        expect(processed).toEqual([]);
    });
});
