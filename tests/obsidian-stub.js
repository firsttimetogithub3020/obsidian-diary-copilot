export const notices = [];
export class Notice { constructor(m){ notices.push(m) } hide(){} }
export class TFile {}
export class MarkdownView {}
export class Modal { constructor(app){ this.app=app } open(){} }
export class Component {}
export const Platform = {};
export const setIcon = () => {};
export const normalizePath = (p) => p;
export let response = null;
export const setResponse = (r) => { response = r };
export const requested = [];
export const requestUrl = async ({ url }) => {
  requested.push(url);
  return { status: 200, json: response, text: "x".repeat(40) };
};
