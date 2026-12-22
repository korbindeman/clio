import type { APIRoute } from "astro";
import { receiveOriginal } from "../../../originals.ts";
export const prerender = false;
// Originals of any type and size, sent in parts before the image itself
// (see originals.ts). The middleware lets only signed-in editors in.
export const POST: APIRoute = ({ request }) => receiveOriginal(request);
export const PUT: APIRoute = ({ request }) => receiveOriginal(request);
