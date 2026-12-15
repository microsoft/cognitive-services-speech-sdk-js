// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as sdk from "../microsoft.cognitiveservices.speech.sdk";
import { AudioOutputFormatImpl } from "../src/sdk/Audio/AudioOutputFormat";

class SupportedMediaSource {
    public static isTypeSupported(): boolean {
        return true;
    }
}

const testIfDOM: jest.It = typeof window === "undefined" ? test.skip : test;
const restorers: (() => void)[] = [];

const replaceProperty = (target: object, key: string, value: unknown): void => {
    const original: PropertyDescriptor | undefined = Object.getOwnPropertyDescriptor(target, key);
    Object.defineProperty(target, key, { configurable: true, value });
    restorers.push((): void => {
        if (original) {
            Object.defineProperty(target, key, original);
        } else {
            Reflect.deleteProperty(target, key);
        }
    });
};

afterEach((): void => {
    jest.restoreAllMocks();
    for (const restore of restorers.reverse()) {
        restore();
    }
    restorers.length = 0;
});

test("pause is safe before an audio element is initialized", (): void => {
    const destination: sdk.SpeakerAudioDestination = new sdk.SpeakerAudioDestination();
    expect((): void => destination.pause()).not.toThrow();
});

testIfDOM.each(["Blob", "MediaSource"])(
    "pause reaches audio restarted through internalAudio and preserves SDK resume (%s)",
    async (backend: string): Promise<void> => {
        replaceProperty(globalThis, "AudioContext", jest.fn());
        replaceProperty(globalThis, "MediaSource", backend === "MediaSource" ? SupportedMediaSource : undefined);
        replaceProperty(URL, "createObjectURL", (): string => "blob:speaker-audio-test");
        jest.spyOn(console, "warn").mockImplementation((): void => undefined);
        // jsdom has no media playback; observe commands sent to the real audio element.
        jest.spyOn(HTMLMediaElement.prototype, "load").mockImplementation((): void => undefined);
        const pause = jest.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation((): void => undefined);
        const play = jest.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);

        const destination: sdk.SpeakerAudioDestination = new sdk.SpeakerAudioDestination();
        destination.format = AudioOutputFormatImpl.fromSpeechSynthesisOutputFormat(
            backend === "MediaSource"
                ? sdk.SpeechSynthesisOutputFormat.Audio16Khz32KBitRateMonoMp3
                : sdk.SpeechSynthesisOutputFormat.Riff16Khz16BitMonoPcm);
        const audio: HTMLAudioElement = destination.internalAudio;

        destination.pause();
        expect(pause).toHaveBeenCalledTimes(1);

        await audio.play();
        destination.pause();
        expect(pause).toHaveBeenCalledTimes(2);

        await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
            destination.resume(resolve, (error: string): void => reject(new Error(error)));
        });
        expect(play).toHaveBeenCalledTimes(2);
        destination.pause();
        expect(pause).toHaveBeenCalledTimes(3);
    },
);
