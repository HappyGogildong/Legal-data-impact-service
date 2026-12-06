import test from 'node:test';
import assert from 'node:assert/strict';
import { planOAuth } from './server.mjs';

const CALLBACK = 'http://localhost:18080/login/oauth2/code/google';
const authorize = query => planOAuth({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(query)}` });
const token = form => planOAuth({ method: 'POST', url: '/oauth/token', form: new URLSearchParams(form).toString() });
const userinfo = authorization => planOAuth({ method: 'GET', url: '/oauth/userinfo', authorization });

test('a full authorize -> token -> userinfo round trip yields the login_hint as sub', () => {
  const redirect = authorize({ response_type: 'code', client_id: 'mock', redirect_uri: CALLBACK, state: 'abc=', login_hint: 'user-7' });
  assert.equal(redirect.status, 302);
  const location = new URL(redirect.headers.location);
  assert.equal(`${location.origin}${location.pathname}`, CALLBACK);
  assert.equal(location.searchParams.get('state'), 'abc=');

  const issued = token({ grant_type: 'authorization_code', code: location.searchParams.get('code'), redirect_uri: CALLBACK });
  assert.equal(issued.status, 200);
  assert.equal(issued.body.token_type, 'Bearer');

  const user = userinfo(`Bearer ${issued.body.access_token}`);
  assert.deepEqual(user, { status: 200, body: { sub: 'user-7', email: 'user-7@loadtest.invalid' } });
});

test('authorize keeps the callback query and adds state only when given', () => {
  const withQuery = new URL(authorize({ redirect_uri: `${CALLBACK}?keep=1`, state: 's', login_hint: 'user-1' }).headers.location);
  assert.equal(withQuery.searchParams.get('keep'), '1');
  assert.equal(withQuery.searchParams.get('code'), 'user-1');

  const withoutState = new URL(authorize({ redirect_uri: CALLBACK, login_hint: 'user-1' }).headers.location);
  assert.equal(withoutState.searchParams.has('state'), false);
});

test('authorize rejects a missing or unsafe login_hint and a bad redirect_uri', () => {
  assert.equal(authorize({ redirect_uri: CALLBACK, state: 's' }).status, 400);
  assert.equal(authorize({ redirect_uri: CALLBACK, state: 's', login_hint: '109876543210987654321' }).status, 400, 'a real Google sub');
  assert.equal(authorize({ redirect_uri: CALLBACK, state: 's', login_hint: 'admin' }).status, 400);
  assert.equal(authorize({ redirect_uri: CALLBACK, state: 's', login_hint: 'user-1 ' }).status, 400);
  assert.equal(authorize({ redirect_uri: 'not a url', state: 's', login_hint: 'user-1' }).status, 400);
});

test('token and userinfo reject what authorize could not have issued', () => {
  assert.equal(token({ grant_type: 'client_credentials', code: 'user-1' }).status, 400);
  assert.equal(token({ grant_type: 'authorization_code', code: 'a/b' }).status, 400);
  assert.equal(userinfo(undefined).status, 401);
  assert.equal(userinfo('Bearer a/b').status, 401);
  assert.equal(userinfo('Bearer 109876543210987654321').status, 401);
});

test('unknown paths are 404', () => {
  assert.equal(planOAuth({ method: 'GET', url: '/.well-known/openid-configuration' }).status, 404);
});
