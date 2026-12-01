import { describe, expect, test } from "bun:test";
import { parseArgs } from "../src/util";

describe("tool argument JSON", () => {
  test("reads ordinary arguments", () => {
    expect(parseArgs("")).toEqual({});
    expect(parseArgs('{"a":1}')).toEqual({ a: 1 });
    expect(parseArgs('{"a":{"b":[1,2]}}')).toEqual({ a: { b: [1, 2] } });
    expect(parseArgs('{"a":"say \\"hi\\""}')).toEqual({ a: 'say "hi"' });
    expect(parseArgs('{"a":"C:\\\\path"}')).toEqual({ a: "C:\\path" });
  });

  test("repairs raw control characters inside a string", () => {
    // Models stream long arguments with literal newlines, which JSON forbids.
    expect(parseArgs('{"command":"line one\nline two"}')).toEqual({ command: "line one\nline two" });
    expect(parseArgs('{"s":"a\tb"}')).toEqual({ s: "a\tb" });
    expect(
      parseArgs("{\"command\":\"@'\n$ErrorActionPreference = 'Stop'\n'@ | Set-Content a.ps1\"}"),
    ).toEqual({
      command: "@'\n$ErrorActionPreference = 'Stop'\n'@ | Set-Content a.ps1",
    });
  });

  test("leaves a valid document alone", () => {
    const raw = '{"a":"x\\ny","b":[1,{"c":"z"}]}';
    expect(parseArgs(raw)).toEqual(JSON.parse(raw));
  });

  test("still rejects a truncated or broken call, so nothing half-runs", () => {
    expect(() => parseArgs('{"command":"echo hi')).toThrow();
    expect(() => parseArgs('{"a":1\n"b":2}')).toThrow();
  });
});
