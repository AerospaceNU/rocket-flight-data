import type { ImportedDataset } from '../importTypes';
import type { AutoDetectOptions } from './core';
import { buildTimeValues } from '../../../shared/timeAxis';

export { getTimeColumn } from '../../../shared/timeAxis';

export type TimeAxis = {
  values: number[];
  title: string;
  hoverLabel: string;
};

export function buildXAxis(dataset: ImportedDataset, options?: AutoDetectOptions): TimeAxis {
  const values = buildTimeValues(dataset.headers, dataset.rows, options);

  if (!values) {
    return {
      values: dataset.rows.map((_, index) => index),
      title: 'Row',
      hoverLabel: 'row'
    };
  }

  return {
    values,
    title: 'Time(s)',
    hoverLabel: 'time'
  };
}
