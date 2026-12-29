// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import { AuthInfo, RecognizerConfig } from "../src/common.speech/Exports";
import { ConnectionFactoryBase } from "../src/common.speech/ConnectionFactoryBase";
import { HeaderNames } from "../src/common.speech/HeaderNames";
import { SpeechConnectionFactory } from "../src/common.speech/SpeechConnectionFactory";
import { PropertyCollection, PropertyId } from "../src/sdk/Exports";

describe("ConnectionFactoryBase.getRedirectUrlFromEndpoint", (): void => {
    const regionalHttpsUrl = "https://eastus.tts.speech.microsoft.com/cognitiveservices/websocket/v1";
    let originalFetch: typeof globalThis.fetch;

    beforeEach((): void => {
        originalFetch = globalThis.fetch;
    });

    afterEach((): void => {
        globalThis.fetch = originalFetch;
        jest.restoreAllMocks();
    });

    test("converts trusted redirects to wss for WebSocket callers", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve(regionalHttpsUrl),
        }) as never;

        const result: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint("https://mycustom.cognitiveservices.azure.com/tts/cognitiveservices/websocket/v1"));
        expect(result.protocol).toEqual("wss:");
        expect(result.hostname).toEqual("eastus.tts.speech.microsoft.com");
    });

    test("keeps https for REST callers", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve(regionalHttpsUrl),
        }) as never;

        const result: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint("https://mycustom.cognitiveservices.azure.com/tts/cognitiveservices/websocket/v1", false));
        expect(result.protocol).toEqual("https:");
    });

    test("returns a secure configured-host fallback on non-200 responses", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({ status: 404 }) as never;

        const endpoint = "https://mycustom.cognitiveservices.azure.com/tts/cognitiveservices/websocket/v1";
        const wsResult: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint));
        expect(wsResult.protocol).toEqual("wss:");
        expect(wsResult.hostname).toEqual(new URL(endpoint).hostname);
        expect(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint, false)).toEqual(endpoint);
    });

    test("does not follow HTTP redirects during discovery", async (): Promise<void> => {
        const fetchMock = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve(regionalHttpsUrl),
        });
        globalThis.fetch = fetchMock as never;

        await ConnectionFactoryBase.getRedirectUrlFromEndpoint("https://mycustom.cognitiveservices.azure.com/");
        expect(fetchMock.mock.calls[0][1]).toEqual(expect.objectContaining({ redirect: "error" }));
    });

    test("keeps discovery and a same-authority redirect on the configured custom port", async (): Promise<void> => {
        const discovery = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("https://speech.example.test:8443/service"));

        await expect(ConnectionFactoryBase.getRedirectUrlFromEndpoint("wss://speech.example.test:8443/")).resolves.toBe("wss://speech.example.test:8443/service");
        expect(discovery).toHaveBeenCalledWith("https://speech.example.test:8443/?GenerateRedirectResponse=true", { redirect: "error" });
    });

    test.each([
        ["wss://westus2.stt.speech.microsoft.com:8443/", "https://westus2.stt.speech.microsoft.com/service", "https://westus2.stt.speech.microsoft.com:8443/"],
        ["ws://speech.example.test/", "https://speech.example.test/service", "https://speech.example.test:80/"],
    ])("rejects a same-host port change from %s", async (endpoint: string, target: string, fallback: string): Promise<void> => {
        const discovery = jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(target));

        await expect(ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint, false)).resolves.toBe(fallback);
        expect(discovery).toHaveBeenCalledWith(`${fallback}?GenerateRedirectResponse=true`, { redirect: "error" });
    });

    test("uses a secure configured-host fallback when discovery fails", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockRejectedValue(new TypeError("redirect")) as never;

        const endpoint = "https://mycustom.cognitiveservices.azure.com/";
        expect(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint)).toEqual("wss://mycustom.cognitiveservices.azure.com/");
    });

    test("uses the configured host for STT when discovery returns an untrusted target", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve("https://attacker.example.com/stt"),
        }) as never;

        const params: PropertyCollection = new PropertyCollection();
        params.setProperty(PropertyId.SpeechServiceConnection_Endpoint, "https://mycustom.cognitiveservices.azure.com/");
        const config: RecognizerConfig = new RecognizerConfig(null, params);

        await new SpeechConnectionFactory().create(
            config,
            new AuthInfo(HeaderNames.Authorization, "Bearer test-token"),
            "connection-id",
        );

        const finalUrl: URL = new URL(config.parameters.getProperty(PropertyId.SpeechServiceConnection_Url, undefined));
        expect(finalUrl.protocol).toEqual("wss:");
        expect(finalUrl.hostname).toEqual("mycustom.cognitiveservices.azure.com");
        expect(finalUrl.pathname).toEqual("/stt/speech/universal/v2");
        expect(finalUrl.searchParams.get(HeaderNames.Authorization)).toEqual("Bearer test-token");
    });

    test("uses a secure fallback when the redirect body is not a URL", async (): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve("not a URL"),
        }) as never;

        const endpoint = "https://mycustom.cognitiveservices.azure.com/stt/speech/universal/v2";
        const result: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint));
        expect(result.protocol).toEqual("wss:");
        expect(result.host).toEqual(new URL(endpoint).host);
        expect(result.pathname).toEqual(new URL(endpoint).pathname);
    });

    test.each([
        ["plaintext http", "http://eastus.tts.speech.microsoft.com/cognitiveservices/websocket/v1"],
        ["plaintext ws", "ws://eastus.tts.speech.microsoft.com/cognitiveservices/websocket/v1"],
        ["ftp scheme", "ftp://eastus.tts.speech.microsoft.com/cognitiveservices/websocket/v1"],
        ["foreign host", "https://attacker.example.com/cognitiveservices/websocket/v1"],
        ["suffix spoofing", "https://evil.speech.microsoft.com.attacker.com/cognitiveservices/websocket/v1"],
        ["suffix without dot boundary", "https://evilspeech.microsoft.com/cognitiveservices/websocket/v1"],
        ["different Cognitive Services resource", "https://other.cognitiveservices.azure.com/stt/speech/universal/v2"],
        ["different China Cognitive Services resource", "https://other.cognitiveservices.azure.cn/stt/speech/universal/v2"],
        ["different US government Cognitive Services resource", "https://other.cognitiveservices.azure.us/stt/speech/universal/v2"],
        ["loopback IPv4", "https://127.0.0.1/speech/recognition/interactive/cognitiveservices/v1"],
        ["loopback IPv6", "https://[::1]/speech/recognition/interactive/cognitiveservices/v1"],
        ["userinfo", "https://user:pass@eastus.tts.speech.microsoft.com/cognitiveservices/websocket/v1"],
        ["non-default port", "https://eastus.tts.speech.microsoft.com:8443/cognitiveservices/websocket/v1"],
    ])("rejects untrusted redirect target: %s", async (_name: string, redirectBody: string): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve(redirectBody),
        }) as never;

        const endpoint = "https://mycustom.cognitiveservices.azure.com/stt/speech/universal/v2";
        const wsResult: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint));
        expect(wsResult.protocol).toEqual("wss:");
        expect(wsResult.host).toEqual(new URL(endpoint).host);
        expect(wsResult.pathname).toEqual(new URL(endpoint).pathname);
        expect(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint, false)).toEqual(endpoint);
    });

    test.each([
        ["regional Speech host", "https://eastus.stt.speech.microsoft.com/stt/speech/universal/v2"],
        ["China Speech host", "https://chinaeast2.stt.speech.azure.cn/stt/speech/universal/v2"],
        ["US government Speech host", "https://usgovvirginia.stt.speech.azure.us/stt/speech/universal/v2"],
        ["explicit default port", "https://eastus.stt.speech.microsoft.com:443/stt/speech/universal/v2"],
        ["same configured host", "https://my-custom-host.example.org/stt/speech/universal/v2?x=1"],
        ["wss scheme", "wss://eastus.stt.speech.microsoft.com/stt/speech/universal/v2"],
    ])("accepts trusted redirect target: %s", async (_name: string, redirectBody: string): Promise<void> => {
        globalThis.fetch = jest.fn().mockResolvedValue({
            status: 200,
            text: (): Promise<string> => Promise.resolve(redirectBody),
        }) as never;

        const endpoint = "https://my-custom-host.example.org/stt/speech/universal/v2";
        const wsResult: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint));
        const restResult: URL = new URL(await ConnectionFactoryBase.getRedirectUrlFromEndpoint(endpoint, false));
        expect(wsResult.protocol).toEqual("wss:");
        expect(restResult.protocol).toEqual("https:");
        expect(wsResult.host).toEqual(new URL(redirectBody).host);
    });

    test("allows a redirect within the configured Cognitive Services resource", async (): Promise<void> => {
        const target = "https://mycustom.cognitiveservices.azure.com/voices";
        jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(target));

        await expect(ConnectionFactoryBase.getRedirectUrlFromEndpoint("https://mycustom.cognitiveservices.azure.com/", false)).resolves.toBe(target);
    });
});
