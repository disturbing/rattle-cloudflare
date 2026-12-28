import { postgresWorker } from '../../../examples/postgres/database.mjs';

export default function setup(project) {
  const fixture = postgresWorker();
  project.provide('postgres', fixture.options);
  return fixture.stop;
}
