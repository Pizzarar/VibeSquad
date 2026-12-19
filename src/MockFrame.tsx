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
};

export default function MockFrame({ html, title = "Mock", className }: MockFrameProps) {
  const built = useMemo(() => getMockFrameProps(html, title), [html, title]);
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
      {...props}
      // CSP Embedded Enforcement (Chromium): same policy as the injected meta, enforced by the parent. React 19 passes
      // unknown lowercase attributes through; @types/react has no `csp`, hence the cast.
      {...({ csp } as Record<string, string>)}
    />
  );
}
