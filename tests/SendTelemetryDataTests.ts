// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

/**
 * Unit tests for ServiceRecognizerBase.sendTelemetryData.
 *
 * A failed telemetry send (for example because the service already closed the socket right
 * after turn.end) must not reject: the rejection would escape the "turn.end" handling in
 * receiveMessage() and end the receive loop silently.
 *
 * The constructor is bypassed with Object.create(), as in SpeechContextSetterTests.
 */

// Break the barrel-export circular dependency chains before any imports
jest.mock("../src/sdk/Audio/AudioConfig", () => ({}));
jest.mock("../src/sdk/Audio/AudioInputStream", () => ({}));
jest.mock("../src/sdk/Audio/AudioOutputStream", () => ({}));
jest.mock("../src/common.browser/Exports", () => ({}));
jest.mock("../src/common.speech/Transcription/Exports", () => ({}));

// Same import order as SpeechContextSetterTests: this avoids the circular-import failure of the barrel exports.
import { PropertyCollection } from "../src/sdk/PropertyCollection";
import { ServiceRecognizerBase } from "../src/common.speech/ServiceRecognizerBase";
import { Settings } from "./Settings";

beforeAll((): void => {
    Settings.LoadSettings();
});

// eslint-disable-next-line no-console
beforeEach((): void => console.info("------------------Starting test case: " + expect.getState().currentTestName + "-------------------------"));

// Keep the import used so it is not elided.
void PropertyCollection;

interface TestableRecognizer {
    privRequestSession: unknown;
    privIsDisposed: boolean;
    fetchConnection: () => Promise<unknown>;
    sendTelemetryData(): Promise<void>;
}

function createTestRecognizer(send: jest.Mock): TestableRecognizer {
    const instance = Object.create(ServiceRecognizerBase.prototype) as TestableRecognizer;
    instance.privIsDisposed = false;
    instance.privRequestSession = {
        getTelemetry: (): string => "{\"Metrics\":[]}",
        requestId: "request-id",
    };
    instance.fetchConnection = (): Promise<unknown> => Promise.resolve({ send });
    return instance;
}

describe("sendTelemetryData", () => {
    test("sends the telemetry message when the connection is usable", async () => {
        const send = jest.fn().mockResolvedValue(undefined);
        const rec = createTestRecognizer(send);

        await expect(rec.sendTelemetryData()).resolves.toBeUndefined();
        expect(send).toHaveBeenCalledTimes(1);
    });

    test("does not reject when the telemetry send fails", async () => {
        const send = jest.fn().mockRejectedValue("websocket send error: Websocket not ready");
        const rec = createTestRecognizer(send);

        await expect(rec.sendTelemetryData()).resolves.toBeUndefined();
        expect(send).toHaveBeenCalledTimes(1);
    });

    test("does not reject when fetching the connection fails", async () => {
        const send = jest.fn();
        const rec = createTestRecognizer(send);
        rec.fetchConnection = (): Promise<unknown> => Promise.reject(new Error("connection failed"));

        await expect(rec.sendTelemetryData()).resolves.toBeUndefined();
        expect(send).not.toHaveBeenCalled();
    });
});
