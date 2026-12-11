// Minimal typing for the pgpass module (no published @types package).
declare module 'pgpass' {
  interface PgPassConnInfo {
    host?: string;
    port?: number | string;
    database?: string;
    user?: string;
  }
  function pgpass(connInfo: PgPassConnInfo, cb: (password: string | undefined) => void): void;
  export default pgpass;
}
