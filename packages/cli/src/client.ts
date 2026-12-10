/** A `fetch` that talks to the daemon's Unix socket whatever the URL says. */
export const unixFetch = (socket: string): typeof fetch =>
  Object.assign((input: string | Request | URL, init?: RequestInit) => fetch(input, { ...init, unix: socket }), {
    preconnect: fetch.preconnect,
  });
