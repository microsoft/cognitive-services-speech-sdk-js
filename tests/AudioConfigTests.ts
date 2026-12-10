// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as sdk from "../microsoft.cognitiveservices.speech.sdk";
import { IAudioStreamNode, IStreamChunk } from "../src/common/Exports";
import { AudioConfigImpl } from "../src/sdk/Audio/AudioConfig";
import { PushAudioInputStreamImpl } from "../src/sdk/Audio/AudioInputStream";

class TestPullCallback extends sdk.PullAudioInputStreamCallback {
    public read(dataBuffer: ArrayBuffer): number {
        new Uint8Array(dataBuffer).fill(42);
        return dataBuffer.byteLength;
    }

    public close(): void {
        return;
    }
}

const sources: { name: string; create: () => sdk.AudioInputStream | sdk.PullAudioInputStreamCallback }[] = [
    { name: "push stream", create: (): sdk.AudioInputStream => sdk.AudioInputStream.createPushStream() },
    { name: "pull stream", create: (): sdk.AudioInputStream => sdk.AudioInputStream.createPullStream(new TestPullCallback()) },
    { name: "pull callback", create: (): sdk.PullAudioInputStreamCallback => new TestPullCallback() },
];

const closeWithCallbacks = async (audio: AudioConfigImpl): Promise<void> => {
    const onClose = jest.fn<void, []>();
    const onError = jest.fn<void, [string]>();
    await new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
        audio.close((): void => {
            onClose();
            resolve();
        }, (error: string): void => {
            onError(error);
            reject(new Error(error));
        });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
};

for (const source of sources) {
    test(`AudioConfig.close accepts a ${source.name} without callbacks`, (): void => {
        const audio: sdk.AudioConfig = sdk.AudioConfig.fromStreamInput(source.create());
        expect((): void => audio.close()).not.toThrow();
    });

    test(`AudioConfig.close completes for a ${source.name}`, async (): Promise<void> => {
        const audio = sdk.AudioConfig.fromStreamInput(source.create()) as AudioConfigImpl;
        await closeWithCallbacks(audio);
    });

    test(`AudioConfig.close can repeat after its ${source.name} is closed`, async (): Promise<void> => {
        const input = source.create();
        const audio = sdk.AudioConfig.fromStreamInput(input) as AudioConfigImpl;
        input.close();
        await closeWithCallbacks(audio);
        await closeWithCallbacks(audio);
    });
}

test("AudioConfig.close preserves buffered push audio and subsequent writes", async (): Promise<void> => {
    const stream = sdk.AudioInputStream.createPushStream() as PushAudioInputStreamImpl;
    const audio = sdk.AudioConfig.fromStreamInput(stream) as AudioConfigImpl;
    stream.write(new Uint8Array([1, 2]).buffer);

    await closeWithCallbacks(audio);
    await closeWithCallbacks(audio);
    stream.write(new Uint8Array([3, 4]).buffer);
    stream.close();
    await closeWithCallbacks(audio);

    const node: IAudioStreamNode = await stream.attach("owner");
    const chunk: IStreamChunk<ArrayBuffer> = await node.read();
    expect(chunk.isEnd).toBe(false);
    expect(new Uint8Array(chunk.buffer)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect((await node.read()).isEnd).toBe(true);
    await node.detach();
});

test.each([false, true])("AudioConfig.close preserves its pull callback (direct input: %s)", async (direct: boolean): Promise<void> => {
    const callback: TestPullCallback = new TestPullCallback();
    const onClose = jest.spyOn(callback, "close");
    const input = direct ? callback : sdk.AudioInputStream.createPullStream(callback);
    const audio = sdk.AudioConfig.fromStreamInput(input) as AudioConfigImpl;

    await closeWithCallbacks(audio);
    await closeWithCallbacks(audio);
    expect(onClose).not.toHaveBeenCalled();

    const node: IAudioStreamNode = await audio.attach("owner");
    const chunk: IStreamChunk<ArrayBuffer> = await node.read();
    expect(chunk.isEnd).toBe(false);
    expect(chunk.buffer.byteLength).toBeGreaterThan(0);
    expect(new Uint8Array(chunk.buffer).every((value: number): boolean => value === 42)).toBe(true);

    input.close();
    await closeWithCallbacks(audio);
    expect(onClose).toHaveBeenCalledTimes(1);
});
