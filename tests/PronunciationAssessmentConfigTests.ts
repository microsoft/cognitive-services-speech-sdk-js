// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import * as sdk from "../microsoft.cognitiveservices.speech.sdk";
import { PronunciationAssessmentOptions } from "../src/common.speech/ServiceMessages/PronunciationScore/PronunciationAssessmentOptions";
import { SpeechContext } from "../src/common.speech/ServiceMessages/SpeechContext";
import { EofTestService, pcmInput, PeerConnection, PeerMessage, simulatedText, testIfNode, wavInput } from "./EofReconnectTestUtils";

const defaultAssessment = {
    referenceText: "reference",
    gradingSystem: "FivePoint",
    granularity: "Phoneme",
    dimension: "Comprehensive",
    enableMiscue: false,
};

describe("Pronunciation assessment phonetic symbols", (): void => {
    test("omits the option by default and after clearing it", (): void => {
        const config = new sdk.PronunciationAssessmentConfig("reference");
        expect(JSON.parse(config.toJSON())).toStrictEqual(defaultAssessment);

        const unsetValues: (boolean | null | undefined)[] = [undefined, null];
        for (const value of unsetValues) {
            config.enablePhoneticSymbols = true;
            expect(JSON.parse(config.toJSON())).toHaveProperty("enablePhoneticSymbols", true);
            config.enablePhoneticSymbols = value;
            expect(JSON.parse(config.toJSON())).toStrictEqual(defaultAssessment);
        }
    });

    test.each([false, true])("serializes %s without changing the other assessment settings", (enablePhoneticSymbols: boolean): void => {
        const config = new sdk.PronunciationAssessmentConfig("reference", sdk.PronunciationAssessmentGradingSystem.HundredMark,
            sdk.PronunciationAssessmentGranularity.Word, true);
        config.phonemeAlphabet = "IPA";
        config.enablePhoneticSymbols = enablePhoneticSymbols;

        expect(JSON.parse(config.toJSON())).toStrictEqual({
            ...defaultAssessment, gradingSystem: "HundredMark", granularity: "Word", enableMiscue: true,
            phonemeAlphabet: "IPA", enablePhoneticSymbols,
        });
    });

    test("preserves FromJSON values until the typed setting overrides all spellings", (): void => {
        const json = { dimension: "Comprehensive", EnablePhoneticSymbols: true, enablePhoneticSymbols: true, previewOption: "value" };
        const config = sdk.PronunciationAssessmentConfig.fromJSON(JSON.stringify(json));
        expect(JSON.parse(config.toJSON())).toStrictEqual(json);

        config.enablePhoneticSymbols = false;
        expect(JSON.parse(config.toJSON())).toStrictEqual({
            dimension: "Comprehensive", enablePhoneticSymbols: false, previewOption: "value",
        });

        config.enablePhoneticSymbols = undefined;
        expect(JSON.parse(config.toJSON())).toStrictEqual(json);
    });

    test("omits null FromJSON values without changing other options", (): void => {
        const config = sdk.PronunciationAssessmentConfig.fromJSON(
            JSON.stringify({ EnablePhoneticSymbols: null, previewOption: null }));
        expect(JSON.parse(config.toJSON())).toStrictEqual({ dimension: "Comprehensive", previewOption: null });
    });

    test("rejects non-boolean values from JavaScript callers", (): void => {
        const config = new sdk.PronunciationAssessmentConfig("reference");
        expect((): void => {
            // @ts-expect-error Simulate an untyped caller.
            config.enablePhoneticSymbols = "false";
        }).toThrow("enablePhoneticSymbols must be a boolean.");
    });

    testIfNode.each([undefined, false, true])("sends the %s option in speech.context after applyTo",
        async (enablePhoneticSymbols: boolean | undefined): Promise<void> => {
            const input = pcmInput();
            const service = new EofTestService(`phonetic-symbols-${String(enablePhoneticSymbols)}`, input);
            const assessments: PronunciationAssessmentOptions[] = [];
            service.onMessage = (peer: PeerConnection, message: PeerMessage): void => {
                if (message.path === "speech.context") {
                    const context = JSON.parse(message.body.toString("utf8")) as SpeechContext;
                    assessments.push(context.phraseDetection?.enrichment?.pronunciationAssessment);
                    peer.send("turn.start", {}, message.turn.requestId);
                } else if (message.path === "audio" && message.body.length === 0) {
                    peer.send("speech.phrase", {
                        RecognitionStatus: "Success", DisplayText: simulatedText, Offset: 0, Duration: 4000000,
                        NBest: [{ Display: simulatedText }],
                    }, message.turn.requestId);
                    peer.send("turn.end", {}, message.turn.requestId);
                }
            };

            await service.run(async (): Promise<void> => {
                const speech = sdk.SpeechConfig.fromEndpoint(service.endpoint, "offline-test-key");
                const audio = sdk.AudioConfig.fromWavFileInput(wavInput(input));
                const recognizer = new sdk.SpeechRecognizer(speech, audio);
                service.resources.push(speech, audio);
                service.clients.push(recognizer);

                const config = new sdk.PronunciationAssessmentConfig("reference");
                config.enablePhoneticSymbols = enablePhoneticSymbols;
                config.applyTo(recognizer);
                const result = await new Promise<sdk.SpeechRecognitionResult>(
                    (resolve: (result: sdk.SpeechRecognitionResult) => void, reject: (error: Error) => void): void =>
                        recognizer.recognizeOnceAsync(resolve, (error: string): void => reject(new Error(error))));

                expect(result.text).toBe(simulatedText);
                expect(assessments).toStrictEqual([enablePhoneticSymbols === undefined ?
                    defaultAssessment : { ...defaultAssessment, enablePhoneticSymbols }]);
            });
        });
});
