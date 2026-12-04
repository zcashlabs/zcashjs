// Stand-in for React Native 0.79.2's own URL and URLSearchParams
// (react-native/Libraries/Blob/URL.js and URLSearchParams.js, MIT, Meta Platforms, Inc.),
// with the Flow types removed and the blob prefix (NativeBlobModule) left out. React Native
// installs these as the global URL and URLSearchParams (Libraries/Core/setUpXHR.js); the
// companion package (packages/react-native/url.js) replaces them. href and toString work,
// most components throw "not implemented". The Hermes run (hermes/run.mjs) uses React
// Native's own file instead; Node has no Flow parser, so this copy stands in here.
function validateBaseUrl(url) {
  // from this MIT-licensed gist: https://gist.github.com/dperini/729294
  return /^(?:(?:(?:https?|ftp):)?\/\/)(?:(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z0-9¡-￿][a-z0-9¡-￿_-]{0,62})?[a-z0-9¡-￿]\.)*(?:[a-z¡-￿]{2,}\.?))(?::\d{2,5})?(?:[/?#]\S*)?$/.test(
    url,
  );
}

export class URLSearchParams {
  _searchParams = [];
  constructor(params) {
    if (typeof params === 'object') Object.keys(params).forEach(key => this.append(key, params[key]));
  }
  append(key, value) { this._searchParams.push([key, value]); }
  delete() { throw new Error('URLSearchParams.delete is not implemented'); }
  get() { throw new Error('URLSearchParams.get is not implemented'); }
  getAll() { throw new Error('URLSearchParams.getAll is not implemented'); }
  has() { throw new Error('URLSearchParams.has is not implemented'); }
  set() { throw new Error('URLSearchParams.set is not implemented'); }
  sort() { throw new Error('URLSearchParams.sort is not implemented'); }
  [Symbol.iterator]() { return this._searchParams[Symbol.iterator](); }
  toString() {
    if (this._searchParams.length === 0) return '';
    const last = this._searchParams.length - 1;
    return this._searchParams.reduce((acc, curr, index) => acc + encodeURIComponent(curr[0]) + '='
      + encodeURIComponent(curr[1]) + (index === last ? '' : '&'), '');
  }
}

export class URL {
  _searchParamsInstance = null;
  static createObjectURL() { throw new Error('Cannot create URL for blob!'); }
  static revokeObjectURL() {}
  constructor(url, base) {
    let baseUrl = null;
    if (!base || validateBaseUrl(url)) {
      this._url = url;
      if (this._url.includes('#')) {
        const split = this._url.split('#');
        const beforeHash = split[0];
        const website = beforeHash.split('://')[1];
        if (!website.includes('/')) this._url = split.join('/#');
      }
      if (!this._url.endsWith('/') && !(this._url.includes('?') || this._url.includes('#'))) this._url += '/';
    } else {
      if (typeof base === 'string') {
        baseUrl = base;
        if (!validateBaseUrl(baseUrl)) throw new TypeError(`Invalid base URL: ${baseUrl}`);
      } else {
        baseUrl = base.toString();
      }
      if (baseUrl.endsWith('/')) baseUrl = baseUrl.slice(0, baseUrl.length - 1);
      if (!url.startsWith('/')) url = `/${url}`;
      if (baseUrl.endsWith(url)) url = '';
      this._url = `${baseUrl}${url}`;
    }
  }
  get hash() { throw new Error('URL.hash is not implemented'); }
  get host() { throw new Error('URL.host is not implemented'); }
  get hostname() { throw new Error('URL.hostname is not implemented'); }
  get href() { return this.toString(); }
  get origin() { throw new Error('URL.origin is not implemented'); }
  get password() { throw new Error('URL.password is not implemented'); }
  get pathname() { throw new Error('URL.pathname not implemented'); }
  get port() { throw new Error('URL.port is not implemented'); }
  get protocol() { throw new Error('URL.protocol is not implemented'); }
  get search() { throw new Error('URL.search is not implemented'); }
  get searchParams() {
    if (this._searchParamsInstance == null) this._searchParamsInstance = new URLSearchParams();
    return this._searchParamsInstance;
  }
  toJSON() { return this.toString(); }
  toString() {
    if (this._searchParamsInstance === null) return this._url;
    const instanceString = this._searchParamsInstance.toString();
    const separator = this._url.indexOf('?') > -1 ? '&' : '?';
    return this._url + separator + instanceString;
  }
  get username() { throw new Error('URL.username is not implemented'); }
}
