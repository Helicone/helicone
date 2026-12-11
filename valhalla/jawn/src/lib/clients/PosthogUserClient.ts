/* eslint-disable @typescript-eslint/no-explicit-any */

import { PostHog } from "posthog-node";

export class PosthogUserClient {
  private readonly posthogClient: PostHog;

  constructor(apiKey: string, posthogHost: string | null = null) {
    this.posthogClient = new PostHog(apiKey, {
      host: posthogHost ?? "https://app.posthog.com",
    });
  }

  public captureEvent(
    event: string,
    properties: Record<string, any>,
    timestamp: Date,
    distinctId: string = crypto.randomUUID(),
    uuid?: string
  ): void {
    this.posthogClient.capture({
      distinctId: distinctId,
      event: event,
      properties: properties,
      timestamp: timestamp,
      ...(uuid ? { uuid } : {}),
    });
  }

  /**
   * Send what capture() queued and stop the client. Rejects when PostHog
   * refused the batch or could not be reached (posthog-node's flush()).
   */
  public async deliver(): Promise<void> {
    try {
      await this.posthogClient.flush();
    } finally {
      await this.posthogClient.shutdown(1_000);
    }
  }
}

export type PostHogEvent = {
  apiKey: string;
  requestId?: string;
  host?: string;
  properties: HeliconeRequestResponseToPosthog;
  createdAt: Date;
};

export type HeliconeRequestResponseToPosthog = {
  model: string;
  temperature: number;
  n: number;
  promptId: string;
  timeToFirstToken: number;
  cost: number;
  provider: string;
  path: string;
  completetionTokens: number;
  promptTokens: number;
  totalTokens: number;
  userId: string;
  countryCode: string;
  requestBodySize: number;
  responseBodySize: number;
  delayMs: number;
  heliconeBackLink: string;
  customProperties: Record<string, string>;
};
