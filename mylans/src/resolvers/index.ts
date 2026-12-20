import Resolver from '@forge/resolver';
import { defineCheckResolvers } from '../check/resolvers';

// A Resolver is a small router: the frontend calls invoke('<name>', payload)
// and Forge runs the matching resolver.define('<name>', ...) handler here, server-side, as the user.
// The panel's resolvers (startCheck, checkStatus, listProjects, listReleases) live in ../check.
const resolver = new Resolver();
defineCheckResolvers(resolver);

// Forge calls this exported handler; the manifest points at it as "resolvers/index.handler".
export const handler = resolver.getDefinitions();
