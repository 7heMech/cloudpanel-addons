import { expect, test } from "bun:test";
import { requestCookie } from "../lib/cookies";

const read = (header: string | null, name: string) =>
  requestCookie(new Request("https://panel.test/", header === null ? {} : { headers: { Cookie: header } }), name);

test("a cookie is found by its exact name, the first one winning", () => {
  expect(read("PHPSESSID=abc123", "PHPSESSID")).toBe("abc123");
  expect(read("a=1; PHPSESSID=abc; b=2", "PHPSESSID")).toBe("abc");
  expect(read("PHPSESSID=first; PHPSESSID=second", "PHPSESSID")).toBe("first");
  expect(read("xPHPSESSID=no; phpsessid=no; PHPSESSIDx=no", "PHPSESSID")).toBeNull();
  expect(read("PHPSESSID", "PHPSESSID")).toBeNull();
  expect(read("PHPSESSID=", "PHPSESSID")).toBe("");
  expect(read("=x", "")).toBeNull();
  expect(read("", "PHPSESSID")).toBeNull();
  expect(read(null, "PHPSESSID")).toBeNull();
  expect(read("token=a=b==", "token")).toBe("a=b==");
});

test("every header reads as Bun.CookieMap read it", () => {
  const headers = [
    "a=1; b=2; c=3", "a=1;b=2;c=3", "  a = 1 ;\tb\t=\t2\t;c=3  ", "a=1; a=2", "a; b=2", "=v; a=1", ";;; a=1 ;;", "a=%41%42; b=%zz; c=%4",
    "a=%C3%A9; b=%ff%fe; c=%E2%82%AC", "a=\"quoted\"; b=\"x y\"", "a=x%3By; b=x%20y; c=+", "%61=1; a=2", "a=1,b=2; c=3", "a==; b=c=d", "a=%00; b=2",
    "a=%c3; b=%C3%28; c=%F0%9F%94%92", "a=1; b", "a=x y; b= x  y ",
  ];
  for (const header of headers) {
    const map = new Bun.CookieMap(header);
    for (const name of ["a", "b", "c", "%61", "missing"]) {
      expect({ header, name, value: read(header, name) }).toEqual({ header, name, value: map.get(name) });
    }
  }
});
