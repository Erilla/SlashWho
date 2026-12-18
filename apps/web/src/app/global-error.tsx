"use client";

/**
 * Replaces the root layout when the layout itself fails (#860). It renders
 * its own document, so it imports nothing from the layout -- no header, no
 * global stylesheet -- and shows nothing about the error. The server has
 * already logged it as `web_request_error`.
 */
export default function GlobalError({ retry }: { retry?: () => void }) {
  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeContent: "center",
          padding: "2rem",
          textAlign: "center",
          fontFamily: "system-ui, sans-serif",
          colorScheme: "light dark"
        }}
      >
        <title>Unable to load this page · Who</title>
        <main>
          <h1>Unable to load this page</h1>
          <p>Please try again. No private diagnostic details are displayed.</p>
          {retry ? (
            <button type="button" onClick={() => retry()}>
              Try again
            </button>
          ) : null}
        </main>
      </body>
    </html>
  );
}
