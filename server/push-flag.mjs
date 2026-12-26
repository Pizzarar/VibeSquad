// server/push-flag.mjs
// Native push (phone + watch alerts) master switch. Off by default (unit-and-native-push).
export function nativePushEnabled(env = process.env) {
  return env.VS_NATIVE_PUSH === '1';
}
