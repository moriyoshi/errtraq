/** What the shell page (`index.html`) exposes to the documents it frames. */
interface ErrtraqDemoHost {
  /** Answers an API or ingest request on the in-memory backend. */
  fetch(request: Request): Promise<Response>;
  readonly dsn: string;
  readonly token: string;
  readonly baseUrl: string;
  onAlert(
    listener: (alert: {
      at: string;
      channel: string;
      title: string;
      body: unknown;
    }) => void,
  ): () => void;
}

interface Window {
  __errtraqDemo?: ErrtraqDemoHost;
}
