import { InMemoryMetricsRepository } from '../../src/repository/repository.ts';
import { testRepository } from './suite.ts';

testRepository('InMemoryMetricsRepository', async () => new InMemoryMetricsRepository());
