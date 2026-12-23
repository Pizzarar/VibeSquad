// @Dra M2: sandboxed live render of an untrusted single-file HTML mock. All security logic lives in mockFrameDoc.ts
// (tested by test/mock-frame-doc.test.mjs and the browser test test/mock-frame-sandbox-e2e.test.mjs); this file only
// spreads those props onto an <iframe>. The srcDoc is a fixed CSP shell that holds the mock in a nested sandboxed
// frame (see buildMockShell). Do not add sandbox tokens or reuse FilePreview's sanitizer here.
import { useMemo } from "react";
import { getMockFrameProps } from "./mockFrameDoc";

export type MockFrameProps = {
  html: string;
  title?: string;
  className?: string;
  /** @Dra seat fix H2: false = script-less preview (empty sandbox token list, same CSP; mockFrameDoc.ts). The station decides per version. */
  scripts?: boolean;
};

export default function MockFrame({ html, title = "Mock", className, scripts = false }: MockFrameProps) {
  const built = useMemo(() => getMockFrameProps(html, title, { scripts }), [html, title, scripts]);
  if (!built.ok) {
    return (
      <div className={className} role="status" data-testid="mock-frame-refused" data-reason={built.reason}>
        {built.message}
      </div>
    );
  }
  const { csp, mockDoc: _mockDoc, ...props } = built.props;
  return (
    <iframe
      className={className}
      data-testid="mock-frame"
      data-scripts={scripts ? "on" : "off"}
      tabIndex={scripts ? undefined : -1}
      inert={!scripts ? true : undefined}
      {...props}
      // CSP Embedded Enforcement (Chromium): same policy as the injected meta, enforced by the parent. React 19 passes
      // unknown lowercase attributes through; @types/react has no `csp`, hence the cast.
      {...({ csp } as Record<string, string>)}
    />
  );
}
