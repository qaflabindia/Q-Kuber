import {loadCentres,configureCentreAction} from '$lib/server/centres-page';
import type {PageServerLoad,Actions} from './$types';
export const load:PageServerLoad=loadCentres;
export const actions:Actions={configure:configureCentreAction};
