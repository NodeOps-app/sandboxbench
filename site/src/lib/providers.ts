export interface Provider {
  id: string;
  name: string;
  url: string;
  plan: string;
  logo?: string;
}

const PROVIDERS: Record<string, Omit<Provider, "id">> = {
  blaxel: { name: "Blaxel", url: "https://blaxel.ai", plan: "8192 MB, 4 vCPU", logo: "blaxel.svg" },
  boat: { name: "boat", url: "https://boat.dev", plan: "default, 4 vCPU, 8 GB", logo: "boat.svg" },
  createos: { name: "CreateOS", url: "https://createos.sh/products/sandbox", plan: "devbox:1, 4 vCPU, 8 GiB", logo: "createos.svg" },
  daytona: { name: "Daytona", url: "https://daytona.io", plan: "large container, 4 vCPU, 8 GiB", logo: "daytona.png" },
  e2b: { name: "E2B", url: "https://e2b.dev", plan: "4 vCPU, 8 GB", logo: "e2b.png" },
  freestyle: { name: "Freestyle", url: "https://freestyle.sh", plan: "ubuntu, 4 vCPU, 8 GiB", logo: "freestyle.png" },
  heaven: { name: "Heaven", url: "https://heaven.dev", plan: "medium, 4 vCPU, 8 GiB", logo: "heaven.svg" },
  instabox: { name: "InstaBox", url: "https://instabox.sh", plan: "agent-browser, 4 vCPU, 8 GiB", logo: "instabox.svg" },
  luxor: { name: "Luxor", url: "https://luxor.ai", plan: "4 vCPU, 8 GiB", logo: "luxor.svg" },
  modal: { name: "Modal", url: "https://modal.com", plan: "4 vCPU, 8 GiB", logo: "modal.svg" },
  namespace: { name: "Namespace", url: "https://namespace.so", plan: "Devbox, 4 vCPU, 8 GB", logo: "namespace.svg" },
  sprites: { name: "Sprites", url: "https://sprites.dev", plan: "4 CPUs, 8 GiB", logo: "sprites.png" },
  vercel: { name: "Vercel Sandbox", url: "https://vercel.com/docs/vercel-sandbox", plan: "4 vCPU, 8 GB", logo: "vercel.png" },
};

export function providerInfo(id: string): Provider {
  const { logo, ...known } = PROVIDERS[id] ?? { name: id, url: "", plan: "" };
  return { id, ...known, ...(logo && { logo: `/logos/${logo}` }) };
}
