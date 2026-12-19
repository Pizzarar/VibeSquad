// @Dra M2: mock input shapes shared by test/mock-frame-doc.test.mjs and test/mock-frame-sandbox-e2e.test.mjs.
// Plain, head-less and adversarial docs (own CSP, meta refresh, <base>, uppercase, comment tricks, </head> in script).
import { MOCK_PROLOGUE } from "../../src/mockFrameDoc.ts";

export const HOSTILE_SHAPES = {
  fragment: `<button onclick="this.textContent='hi'">x</button>`,
  textOnly: `just words`,
  fullDoc: `<!DOCTYPE html><html><head><title>t</title></head><body><p>x</p></body></html>`,
  noHead: `<html><body><script>document.title='x'</script></body></html>`,
  bodyOnly: `<body><p>x</p></body>`,
  scriptFirst: `<script>fetch("http://127.0.0.1:1/")</script><p>x</p>`,
  ownLooseCsp: `<html><head><meta http-equiv="Content-Security-Policy" content="default-src *; connect-src *"></head><body></body></html>`,
  metaRefresh: `<head><meta http-equiv="refresh" content="0;url=http://127.0.0.1:1/x"></head>`,
  baseTag: `<head><base href="http://127.0.0.1:1/"><link rel="stylesheet" href="a.css"></head>`,
  upperCase: `<!DOCTYPE HTML><HTML><HEAD><META HTTP-EQUIV="CONTENT-SECURITY-POLICY" CONTENT="default-src *"><BASE HREF="http://x/"></HEAD><BODY></BODY></HTML>`,
  commentTrick: `<!-- <meta http-equiv="Content-Security-Policy" content="default-src *"> --><!--><head><base href="http://x/">`,
  unclosedComment: `<!-- never closed <head><meta http-equiv="refresh" content="0;url=http://x/">`,
  headCloseInScript: `<html><head><script>var s="</head><body>";</script><base href="http://x/"></head></html>`,
  scriptCloseInString: `<script>var s="</script><meta http-equiv=refresh content='0;url=http://x/'>";</script>`,
  doubleHead: `<head></head><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>`,
  bomAndXml: `﻿<?xml version="1.0"?><html><head></head></html>`,
  plaintext: `<plaintext><head><meta http-equiv="refresh" content="0">`,
  noscriptHead: `<head><noscript><meta http-equiv="refresh" content="0;url=http://x/"></noscript></head>`,
  nullBytes: `\u0000<head>\u0000<base href="http://x/">`,
  templateTrick: `<template><head></template><base href="http://x/">`,
  svgForeign: `<svg><script>fetch("http://x/")</script><meta http-equiv="refresh" content="0"></svg>`,
  ownPrologueCopy: MOCK_PROLOGUE.replace("default-src 'none'", "default-src *"),
};
