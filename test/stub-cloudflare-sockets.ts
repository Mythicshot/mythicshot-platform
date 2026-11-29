// Test only, Node configuration: what `cloudflare:sockets` is when the Worker's mail code
// (src/cloudflare/mail.ts) is loaded outside the Workers runtime. Every test hands in a socket
// that lives in memory; one that reached this would connect nowhere, and says so.
export function connect(): never {
  throw new Error("no socket outside the Workers runtime: tests hand in their own");
}
