import { receiveOriginal } from "../../../originals.js";
export const prerender = false;
// Originals of any type and size, sent in parts before the image itself
// (see originals.ts). The middleware lets only signed-in editors in.
export const POST = ({ request }) => receiveOriginal(request);
export const PUT = ({ request }) => receiveOriginal(request);
