// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license.

import {
    ServicePropertiesPropertyName,
} from "../common.speech/Exports.js";
import { ConnectionRedirectEvent, Events, IConnection, IStringDictionary } from "../common/Exports.js";
import { Contracts } from "../sdk/Contracts.js";
import { PropertyId } from "../sdk/Exports.js";
import { AuthInfo, IConnectionFactory, RecognizerConfig } from "./Exports.js";
import { QueryParameterNames } from "./QueryParameterNames.js";

export abstract class ConnectionFactoryBase implements IConnectionFactory {

    public static getHostSuffix(region: string): string {
        if (region !== undefined) {
            Contracts.throwIfInvalidRegion(region);
            if (region.toLowerCase().startsWith("china")) {
                return ".azure.cn";
            }
            if (region.toLowerCase().startsWith("usgov")) {
                return ".azure.us";
            }
        }
        return ".microsoft.com";
    }

    public abstract create(
        config: RecognizerConfig,
        authInfo: AuthInfo,
        connectionId?: string): Promise<IConnection>;

    protected setCommonUrlParams(
        config: RecognizerConfig,
        queryParams: IStringDictionary<string>,
        endpoint: string): void {

        const propertyIdToParameterMap: Map<number, string> = new Map([
            [PropertyId.Speech_SegmentationSilenceTimeoutMs, QueryParameterNames.SegmentationSilenceTimeoutMs],
            [PropertyId.SpeechServiceConnection_EnableAudioLogging, QueryParameterNames.EnableAudioLogging],
            [PropertyId.SpeechServiceConnection_EndSilenceTimeoutMs, QueryParameterNames.EndSilenceTimeoutMs],
            [PropertyId.SpeechServiceConnection_InitialSilenceTimeoutMs, QueryParameterNames.InitialSilenceTimeoutMs],
            [PropertyId.SpeechServiceResponse_ProfanityOption, QueryParameterNames.Profanity],
            [PropertyId.SpeechServiceResponse_RequestWordLevelTimestamps, QueryParameterNames.EnableWordLevelTimestamps],
            [PropertyId.SpeechServiceResponse_StablePartialResultThreshold, QueryParameterNames.StableIntermediateThreshold],
        ]);

        propertyIdToParameterMap.forEach((parameterName: string, propertyId: PropertyId): void => {
            this.setUrlParameter(propertyId, parameterName, config, queryParams, endpoint);
        });


        const serviceProperties: IStringDictionary<string> = JSON.parse(config.parameters.getProperty(ServicePropertiesPropertyName, "{}")) as IStringDictionary<string>;

        Object.keys(serviceProperties).forEach((value: string): void => {
            queryParams[value] = serviceProperties[value];
        });
    }

    protected setUrlParameter(
        propId: PropertyId,
        parameterName: string,
        config: RecognizerConfig,
        queryParams: IStringDictionary<string>,
        endpoint: string): void {

        const value: string = config.parameters.getProperty(propId, undefined);

        // FIXME: The .search() check will incorrectly match parameter name anywhere in the string
        //        including e.g. the path portion, or even as a substring of other query parameters
        if (value && (!endpoint || endpoint.search(parameterName) === -1)) {
            queryParams[parameterName] = value.toLocaleLowerCase();
        }
    }

    public static async getRedirectUrlFromEndpoint(endpoint: string, useWebSocketProtocol: boolean = true): Promise<string> {
        const fallbackUrl: URL = new URL(endpoint);
        // Preserve the effective port when changing to a TLS scheme with a different default.
        const configuredPort: string = fallbackUrl.port || (fallbackUrl.protocol === "http:" || fallbackUrl.protocol === "ws:" ? "80" : "");
        fallbackUrl.protocol = useWebSocketProtocol ? "wss:" : "https:";
        fallbackUrl.port = configuredPort;

        // make a rest call to the endpoint to get the redirect url
        const redirectUrl: URL = new URL(fallbackUrl);
        redirectUrl.protocol = "https:";
        const params: URLSearchParams = redirectUrl.searchParams;
        params.append("GenerateRedirectResponse", "true");

        const redirectedUrlString: string = redirectUrl.toString();
        Events.instance.onEvent(new ConnectionRedirectEvent("", redirectedUrlString, undefined, "ConnectionFactoryBase: redirectUrl request"));

        let redirectResponse: Response;
        try {
            // HTTP-level redirects must not be followed: they would bypass the target validation below.
            redirectResponse = await fetch(redirectedUrlString, { redirect: "error" });
        } catch {
            Events.instance.onEvent(new ConnectionRedirectEvent("", "", endpoint, "ConnectionFactoryBase: redirect discovery failed"));
            return fallbackUrl.toString();
        }

        if (redirectResponse.status !== 200) {
            return fallbackUrl.toString();
        }

        const redirectUrlString = await redirectResponse.text();

        let redirectTarget: URL;
        try {
            redirectTarget = new URL(redirectUrlString.trim());
        } catch {
            Events.instance.onEvent(new ConnectionRedirectEvent("", "", endpoint, "ConnectionFactoryBase: invalid redirect target ignored"));
            return fallbackUrl.toString();
        }

        if (!ConnectionFactoryBase.isTrustedRedirectTarget(redirectTarget, fallbackUrl)) {
            Events.instance.onEvent(new ConnectionRedirectEvent("", "", endpoint, "ConnectionFactoryBase: untrusted redirect target ignored"));
            return fallbackUrl.toString();
        }

        Events.instance.onEvent(new ConnectionRedirectEvent("", redirectTarget.toString(), endpoint, "ConnectionFactoryBase: redirectUrlString"));

        // WebSocket callers need the wss scheme; REST callers (e.g. voices/list) need https.
        redirectTarget.protocol = useWebSocketProtocol ? "wss:" : "https:";
        return redirectTarget.toString();
    }

    private static readonly trustedRedirectHostSuffixes: string[] = [
        ".speech.microsoft.com",
        ".speech.azure.cn",
        ".speech.azure.us",
    ];

    private static isTrustedRedirectTarget(target: URL, configuredEndpoint: URL): boolean {
        if (target.protocol !== "https:" && target.protocol !== "wss:") {
            return false;
        }
        if (target.username !== "" || target.password !== "") {
            return false;
        }
        if (target.hostname === configuredEndpoint.hostname) {
            return target.port === configuredEndpoint.port;
        }
        // A different host must be a Speech service host on the default TLS port.
        return target.port === "" &&
            ConnectionFactoryBase.trustedRedirectHostSuffixes.some((suffix: string): boolean => target.hostname.endsWith(suffix));
    }

}
