/** The dashboard build emits imported fonts as hashed files and hands back their URL. */
declare module "*.woff2" {
  const url: string;
  export default url;
}
