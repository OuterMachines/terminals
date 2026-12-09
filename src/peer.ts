import { dlopen, FFIType, ptr } from "bun:ffi"
import { Effect } from "effect"

const MAC_SOL_LOCAL = 0
const MAC_LOCAL_PEERCRED = 1
const LINUX_SOL_SOCKET = 1
const LINUX_SO_PEERCRED = 17
const UID_OFFSET = 4

export const peerUid = (descriptor: number) =>
  Effect.try({
    try: () => {
      const mac = process.platform === "darwin"
      const libc = dlopen(mac ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
        getsockopt: {
          args: [
            FFIType.i32,
            FFIType.i32,
            FFIType.i32,
            FFIType.ptr,
            FFIType.ptr,
          ],
          returns: FFIType.i32,
        },
      })
      const credential = new Uint8Array(mac ? 76 : 12)
      const length = new Uint32Array([credential.length])
      const answered = libc.symbols.getsockopt(
        descriptor,
        mac ? MAC_SOL_LOCAL : LINUX_SOL_SOCKET,
        mac ? MAC_LOCAL_PEERCRED : LINUX_SO_PEERCRED,
        ptr(credential),
        ptr(length),
      )
      libc.close()
      if (answered !== 0) return null
      return new DataView(credential.buffer).getUint32(UID_OFFSET, true)
    },
    catch: () => null,
  }).pipe(Effect.orElseSucceed(() => null))
