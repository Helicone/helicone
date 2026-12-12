// Stand-in for "cloudflare:workers" in the Node log-builder bundle. The bundle
// reaches Durable Object classes through shared imports but never constructs one.
export class DurableObject {
  constructor() {
    throw new Error("Durable Objects are not available in the log builder");
  }
}
