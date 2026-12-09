declare module "bun" {
  interface Socket {
    readonly fd: number
  }
}

export {}
