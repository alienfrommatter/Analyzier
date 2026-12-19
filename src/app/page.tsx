/**
 * This service has no screens of its own (Stack Standard §8: the Analyzer's
 * screens are the analyzer-dashboard app). This page only says what it is.
 */
export default function Home() {
  return (
    <main>
      <h1>HiveNest Analyzer</h1>
      <p>This is the website-checking service. People use it through the Analyzer dashboard and the client portal.</p>
      <p>
        Health: <code>/api/health</code> · Readiness: <code>/api/health/ready</code>
      </p>
    </main>
  );
}
