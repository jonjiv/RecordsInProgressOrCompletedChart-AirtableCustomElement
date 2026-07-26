import './style.css';
import React, { useMemo, useState } from 'react';
import { initializeBlock, useBase, useRecords, useCustomProperties } from '@airtable/blocks/interface/ui';
import { FieldType, FieldConfig, Field } from '@airtable/blocks/interface/models';
import {
  ComposedChart,
  Line,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
  Brush,
} from 'recharts';

function getCustomProperties(base: ReturnType<typeof useBase>) {
  const table = base.tables[0];
  if (!table) return [];

  const isDateField = (field: { id: Field['id']; config: FieldConfig }) =>
    field.config.type === FieldType.DATE ||
    field.config.type === FieldType.DATE_TIME ||
    field.config.type === FieldType.CREATED_TIME ||
    field.config.type === FieldType.FORMULA ||
    field.config.type === FieldType.LAST_MODIFIED_TIME;

  const dateFields = table.fields.filter(isDateField);
  const defaultStartField = dateFields.find((f) => f.name.toLowerCase().includes('created'));
  const defaultEndField = dateFields.find((f) => f.name.toLowerCase().includes('completed'));

  return [
    {
      key: 'startDateField',
      label: 'Start date',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultStartField,
    },
    {
      key: 'endDateField',
      label: 'End date',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultEndField,
    },
    {
      key: 'completedDateField',
      label: 'Completed date (for count bars)',
      type: 'field' as const,
      table,
      shouldFieldBeAllowed: isDateField,
      defaultValue: defaultEndField,
    },
    {
      key: 'title',
      label: 'Chart Title',
      type: 'string' as const,
      defaultValue: 'Projects In Progress Over Time',
    },
  ];
}

interface DataPoint {
  date: string;
  timestamp: number;
  count: number;
  rollingAvg?: number;
  completedCount?: number;
}

type CompletedInterval = 'day' | 'week' | 'month' | 'year';

const COMPLETED_INTERVAL_OPTIONS: { value: CompletedInterval; label: string }[] = [
  { value: 'day', label: 'Days' },
  { value: 'week', label: 'Weeks' },
  { value: 'month', label: 'Months' },
  { value: 'year', label: 'Years' },
];

// Returns a stable key identifying the bucket a date falls into for the given interval.
// The key is the ISO date (YYYY-MM-DD) of the bucket's anchor day so it can double as a
// lookup against the daily data points on the chart's categorical X axis.
function getBucketKey(date: Date, interval: CompletedInterval): string {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  switch (interval) {
    case 'week': {
      // Anchor to the Monday of the week.
      const dayOfWeek = d.getDay(); // 0 = Sun .. 6 = Sat
      const daysSinceMonday = (dayOfWeek + 6) % 7;
      d.setDate(d.getDate() - daysSinceMonday);
      break;
    }
    case 'month':
      d.setDate(1);
      break;
    case 'year':
      d.setMonth(0, 1);
      break;
    case 'day':
    default:
      break;
  }
  return d.toISOString().split('T')[0] ?? '';
}

function ProjectsInProgressChart(): React.ReactElement {
  const base = useBase();
  const table = base.tables[0];
  const { customPropertyValueByKey, errorState } = useCustomProperties(getCustomProperties);
  const [isRollingAvgVisible, setIsRollingAvgVisible] = useState(false);
  const [rollingAverageDays, setRollingAverageDays] = useState(30);
  const [isCompletedCountVisible, setIsCompletedCountVisible] = useState(false);
  const [completedInterval, setCompletedInterval] = useState<CompletedInterval>('week');
  const [isDarkMode, setIsDarkMode] = useState(false);
  // The Brush's live range is tracked in a ref (updated on every drag tick) rather
  // than React state, so dragging does NOT re-render the chart. Re-rendering on each
  // drag tick rebuilds every child with new inline props, which makes recharts bump
  // its updateId and reset the Brush traveller mid-drag (the "1px per drag" bug).
  // Preset buttons apply a range by bumping `brushKey`, which remounts the Brush.
  const liveBrushRange = React.useRef<{ startIndex?: number; endIndex?: number }>({});
  const [brushKey, setBrushKey] = useState(0);

  const theme = isDarkMode ? {
    bg: 'bg-gray-900',
    textMain: 'text-gray-200',
    textMuted: 'text-gray-400',
    axisStroke: '#9ca3af',
    axisLine: '#4b5563',
    gridStroke: '#374151',
    tooltipBg: '#1f2937',
    tooltipBorder: '#374151',
    brushFill: '#374151',
    brushStroke: '#9ca3af',
    yearLine: '#6b7280',
    monthLine: '#374151',
  } : {
    bg: 'bg-white',
    textMain: 'text-gray-800',
    textMuted: 'text-gray-600',
    axisStroke: '#6b7280',
    axisLine: '#d1d5db',
    gridStroke: '#e5e7eb',
    tooltipBg: 'white',
    tooltipBorder: '#e5e7eb',
    brushFill: '#e5e7eb',
    brushStroke: '#3b3b3bff',
    yearLine: '#e5e7eb',
    monthLine: '#e5e7eb',
  };

  const startDateField = customPropertyValueByKey?.startDateField as Field | undefined;
  const endDateField = customPropertyValueByKey?.endDateField as Field | undefined;
  const completedDateField = customPropertyValueByKey?.completedDateField as Field | undefined;
  const chartTitle = (customPropertyValueByKey?.title as string) || 'Projects In Progress Over Time';
  const showRollingAverage = true;

  const prevDataLength = React.useRef(0);

  const records = useRecords(table);

  const chartData = useMemo(() => {
    if (!startDateField || !endDateField || !records || records.length === 0) {
      return [];
    }

    const projectRanges: { start: Date; end: Date }[] = [];
    const completedDates: Date[] = [];
    let minDate: Date | null = null;
    let maxDate: Date | null = null;

    const parseDateCell = (value: unknown): Date | null => {
      if (!value) return null;
      const dateStr = typeof value === 'string' ? value : (value as { date?: string }).date || String(value);
      const parsed = new Date(dateStr);
      return isNaN(parsed.getTime()) ? null : parsed;
    };

    for (const record of records) {
      const startDate = parseDateCell(record.getCellValue(startDateField));
      const endDate = parseDateCell(record.getCellValue(endDateField));

      if (!startDate || !endDate) continue;
      if (endDate < startDate) continue;

      projectRanges.push({ start: startDate, end: endDate });

      if (!minDate || startDate < minDate) minDate = startDate;
      if (!maxDate || endDate > maxDate) maxDate = endDate;
    }

    // Collect the completed dates for the count bars. These are counted independently of
    // the in-progress ranges, and the chart's date domain is expanded to include them so
    // every completion is visible on the same X axis.
    if (completedDateField) {
      for (const record of records) {
        const completedDate = parseDateCell(record.getCellValue(completedDateField));
        if (!completedDate) continue;
        completedDates.push(completedDate);

        if (!minDate || completedDate < minDate) minDate = completedDate;
        if (!maxDate || completedDate > maxDate) maxDate = completedDate;
      }
    }

    if (!minDate || !maxDate || projectRanges.length === 0) {
      return [];
    }

    // Tally completions into interval buckets keyed by the bucket's anchor day.
    const completedCountByBucket = new Map<string, number>();
    for (const completedDate of completedDates) {
      const key = getBucketKey(completedDate, completedInterval);
      completedCountByBucket.set(key, (completedCountByBucket.get(key) ?? 0) + 1);
    }
    // Track which buckets have already been placed so each bucket's total lands on the
    // first day of that bucket within the data range (one bar per bucket).
    const placedBuckets = new Set<string>();

    const data: DataPoint[] = [];
    const currentDate = new Date(minDate);
    currentDate.setHours(0, 0, 0, 0);
    maxDate.setHours(0, 0, 0, 0);

    while (currentDate <= maxDate) {
      let count = 0;
      for (const range of projectRanges) {
        const rangeStart = new Date(range.start);
        rangeStart.setHours(0, 0, 0, 0);
        const rangeEnd = new Date(range.end);
        rangeEnd.setHours(0, 0, 0, 0);

        if (currentDate >= rangeStart && currentDate <= rangeEnd) {
          count++;
        }
      }

      const dateStr = currentDate.toISOString().split('T')[0] ?? '';

      // Place each bucket's total completion count on the first day of the bucket that
      // appears in the data range; all other days stay undefined so bars don't stack and
      // the tooltip only shows a completion figure on the bucket's anchor day.
      let completedCount: number | undefined;
      const bucketKey = getBucketKey(currentDate, completedInterval);
      if (completedCountByBucket.has(bucketKey) && !placedBuckets.has(bucketKey)) {
        completedCount = completedCountByBucket.get(bucketKey);
        placedBuckets.add(bucketKey);
      }

      data.push({
        date: dateStr,
        timestamp: currentDate.getTime(),
        count,
        completedCount,
      });

      currentDate.setDate(currentDate.getDate() + 1);
    }

    if (showRollingAverage && rollingAverageDays > 1) {
      for (let i = 0; i < data.length; i++) {
        const startIdx = Math.max(0, i - rollingAverageDays + 1);
        let sum = 0;
        let validCount = 0;
        for (let j = startIdx; j <= i; j++) {
          const dataPoint = data[j];
          if (dataPoint) {
            sum += dataPoint.count;
            validCount++;
          }
        }
        const point = data[i];
        if (point) {
          point.rollingAvg = validCount > 0 ? sum / validCount : 0;
        }
      }
    }

    return data;
  }, [records, startDateField, endDateField, completedDateField, completedInterval, showRollingAverage, rollingAverageDays]);

  const timeBoundaries = useMemo(() => {
    if (chartData.length === 0) return [];

    const boundaries: { date: string; label: string; isYear: boolean; year: number }[] = [];
    let currentMonth = -1;
    let currentYear = -1;

    for (const point of chartData) {
      const dateParts = point.date.split('-');
      if (dateParts.length !== 3) continue;

      const year = parseInt(dateParts[0], 10);
      const month = parseInt(dateParts[1], 10) - 1;

      if (year !== currentYear || month !== currentMonth) {
        const isYear = year !== currentYear;
        currentYear = year;
        currentMonth = month;

        const dateObj = new Date(year, month, 1);
        const label = isYear ? String(year) : dateObj.toLocaleDateString('en-US', { month: 'short' });

        boundaries.push({ date: point.date, label, isYear, year });
      }
    }

    return boundaries;
  }, [chartData]);

  const yearBoundaries = useMemo(() => {
    return timeBoundaries.filter((b) => b.isYear);
  }, [timeBoundaries]);

  if (errorState) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-4`}>
        <p className="text-red-500">Error loading custom properties</p>
      </div>
    );
  }

  if (!startDateField || !endDateField) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-8`}>
        <div className="text-center max-w-md">
          <p className={`${theme.textMuted} text-lg mb-4`}>
            Please configure the Start Date and End Date fields in the properties panel.
          </p>
          <p className={`${theme.textMuted} text-sm opacity-80`}>
            Select date fields that represent when projects start and when they are completed.
          </p>
        </div>
      </div>
    );
  }

  if (chartData.length === 0) {
    return (
      <div className={`flex items-center justify-center h-full ${theme.bg} p-8`}>
        <div className="text-center">
          <p className={`${theme.textMuted} text-lg`}>
            No valid project data found.
          </p>
          <p className={`${theme.textMuted} text-sm opacity-80 mt-2`}>
            Ensure records have both start and end dates, with end dates after start dates.
          </p>
        </div>
      </div>
    );
  }

  const formatBrushTick = (value: string) => {
    const boundary = timeBoundaries.find((b) => b.date === value);
    if (boundary) {
      return boundary.label;
    }
    return '';
  };

  const xTicks = timeBoundaries.map((b) => b.date);

  const applyBrushRange = (startIndex: number, endIndex: number) => {
    // Set the live range and remount the Brush (via key) so it adopts the preset.
    // Deliberately avoids state that re-renders on every drag tick — see liveBrushRange.
    liveBrushRange.current = { startIndex, endIndex };
    setBrushKey((k) => k + 1);
  };

  const handleRangeClick = (rangeType: string) => {
    if (chartData.length === 0) return;
    const lastIndex = chartData.length - 1;
    const lastDate = new Date(chartData[lastIndex].timestamp);
    let targetDate = new Date(lastDate);

    switch (rangeType) {
      case '1W':
        targetDate.setDate(targetDate.getDate() - 7);
        break;
      case '1M':
        targetDate.setMonth(targetDate.getMonth() - 1);
        break;
      case '6M':
        targetDate.setMonth(targetDate.getMonth() - 6);
        break;
      case 'YTD':
        targetDate = new Date(lastDate.getFullYear(), 0, 1);
        break;
      case '1Y':
        targetDate.setFullYear(targetDate.getFullYear() - 1);
        break;
      case 'All':
        applyBrushRange(0, lastIndex);
        return;
    }

    const targetTime = targetDate.getTime();
    let startIndex = chartData.findIndex(d => d.timestamp >= targetTime);
    if (startIndex === -1) startIndex = 0;

    applyBrushRange(startIndex, lastIndex);
  };

  React.useEffect(() => {
    if (chartData.length === 0) return;
    
    // Default to '1Y' when data first loads
    if (prevDataLength.current === 0) {
      handleRangeClick('1Y');
    }
    prevDataLength.current = chartData.length;
  }, [chartData.length]);

  return (
    <div className={`w-full h-full ${theme.bg} p-4 flex flex-col transition-colors duration-300`}>
      <div className="mb-4">
        <h2 className={`text-lg font-semibold ${theme.textMain} mb-2`}>
          {chartTitle}
        </h2>
        <div className="flex gap-2">
          {['1W', '1M', '6M', 'YTD', '1Y', 'All'].map((range) => (
            <button
              key={range}
              onClick={() => handleRangeClick(range)}
              className={`px-3 py-1 text-xs font-medium rounded border transition-colors ${
                isDarkMode 
                  ? 'bg-gray-800 border-gray-600 text-gray-200 hover:bg-gray-700' 
                  : 'bg-white border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {range}
            </button>
          ))}
        </div>
      </div>
      <div className="flex-1 min-h-0">
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart
            data={chartData}
            margin={{ top: 20, right: 30, left: 20, bottom: 35 }}
          >
            <CartesianGrid vertical={false} strokeDasharray="3 3" stroke={theme.gridStroke} />
            <XAxis
              dataKey="date"
              height={50}
              tickLine={{ stroke: theme.axisStroke }}
              axisLine={{ stroke: theme.axisLine }}
              ticks={xTicks}
              interval={0}
              tick={(props: any) => {
                const { x, y, payload } = props;
                const boundary = timeBoundaries.find((b) => b.date === payload.value);
                if (!boundary) return null;

                const dateParts = boundary.date.split('-');
                const monthIndex = parseInt(dateParts[1], 10) - 1;
                const monthName = new Date(2000, monthIndex, 1).toLocaleDateString('en-US', { month: 'short' });

                return (
                  <g transform={`translate(${x},${y})`}>
                    <text
                      x={0}
                      y={0}
                      dy={16}
                      textAnchor="middle"
                      fill={theme.axisStroke}
                      fontSize={10}
                      fontWeight={400}
                    >
                      {boundary.isYear ? monthName : boundary.label}
                    </text>
                    {boundary.isYear && (
                      <text
                        x={0}
                        y={0}
                        dy={28}
                        textAnchor="middle"
                        fill={theme.axisStroke}
                        fontSize={12}
                        fontWeight={600}
                      >
                        {boundary.label}
                      </text>
                    )}
                  </g>
                );
              }}
            />
            <YAxis
              tick={{ fontSize: 12, fill: theme.axisStroke }}
              tickLine={{ stroke: theme.axisStroke }}
              axisLine={{ stroke: theme.axisLine }}
              label={{
                value: 'Projects In Progress',
                angle: -90,
                position: 'insideLeft',
                style: { textAnchor: 'middle', fill: theme.axisStroke, fontSize: 12 },
              }}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: theme.tooltipBg,
                border: `1px solid ${theme.tooltipBorder}`,
                borderRadius: '6px',
                fontSize: '12px',
                color: theme.axisStroke
              }}
              itemStyle={{ color: theme.textMain }}
              formatter={(value: number, name: string) => {
                if (name === 'rollingAvg') {
                  return [value.toFixed(1), `${rollingAverageDays}-Day Avg`];
                }
                if (name === 'completedCount') {
                  const intervalLabel = {
                    day: 'Daily',
                    week: 'Weekly',
                    month: 'Monthly',
                    year: 'Yearly',
                  }[completedInterval];
                  return [value, `${intervalLabel} Completed`];
                }
                return [value, 'Projects'];
              }}
              labelFormatter={(label: string) => {
                const date = new Date(label);
                return date.toLocaleDateString('en-US', {
                  weekday: 'short',
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
                });
              }}
            />
            {timeBoundaries.filter(b => !b.isYear).map((boundary) => (
              <ReferenceLine
                key={boundary.date}
                x={boundary.date}
                stroke={theme.monthLine}
                strokeDasharray="3 3"
                strokeOpacity={isDarkMode ? 0.4 : 0.2}
              />
            ))}
            {yearBoundaries.map((boundary) => (
              <ReferenceLine
                key={boundary.year}
                x={boundary.date}
                stroke={theme.yearLine}
                strokeWidth={isDarkMode ? 1 : 2}
                strokeDasharray="none"
              />
            ))}
            {isCompletedCountVisible && (
              <Bar
                dataKey="completedCount"
                fill="#16a34a"
                fillOpacity={0.75}
                name="completedCount"
                isAnimationActive={false}
              />
            )}
            <Line
              type="monotone"
              dataKey="count"
              stroke="#166ee1"
              strokeWidth={1.5}
              dot={false}
              name="count"
            />
            {showRollingAverage && isRollingAvgVisible && (
              <Line
                type="monotone"
                dataKey="rollingAvg"
                stroke="#dc043b"
                strokeWidth={2}
                dot={false}
                name="rollingAvg"
              />
            )}
            <Brush
              key={brushKey}
              dataKey="date"
              height={30}
              fill={theme.brushFill}
              stroke={theme.brushStroke}
              tickFormatter={formatBrushTick}
              startIndex={liveBrushRange.current.startIndex}
              endIndex={liveBrushRange.current.endIndex}
              onChange={(newRange: any) => {
                // Track the drag position without triggering a re-render. Keeping this
                // in sync with the chart's internal range prevents a snap-back when an
                // unrelated re-render (e.g. dark-mode toggle) rebuilds the children.
                liveBrushRange.current = { startIndex: newRange.startIndex, endIndex: newRange.endIndex };
              }}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className={`mt-4 flex flex-wrap items-start gap-6 text-sm ${theme.textMuted}`}>
        <div className="flex items-center gap-2">
          <div className="w-4 h-0.5 bg-blue-500"></div>
          <span>Daily Count</span>
        </div>
        {showRollingAverage && (
          <div className="flex flex-col gap-2">
            <div
              className={`flex items-center gap-2 cursor-pointer transition-opacity ${!isRollingAvgVisible ? 'opacity-50' : ''}`}
              onClick={() => setIsRollingAvgVisible(!isRollingAvgVisible)}
            >
              <div className="w-4 h-0.5 bg-red-500"></div>
              <span>{rollingAverageDays}-Day Rolling Average</span>
            </div>
            {isRollingAvgVisible && (
              <div className="flex items-center gap-2 ml-6">
                <input
                  type="range"
                  min="10"
                  max="365"
                  value={rollingAverageDays}
                  onChange={(e) => setRollingAverageDays(parseInt(e.target.value, 10))}
                  className={`w-32 h-1 rounded-lg appearance-none cursor-pointer ${isDarkMode ? 'bg-gray-600' : 'bg-gray-200'}`}
                />
              </div>
            )}
          </div>
        )}
        <div className="flex items-center gap-3">
          <div
            className={`flex items-center gap-2 cursor-pointer transition-opacity ${!isCompletedCountVisible ? 'opacity-50' : ''}`}
            onClick={() => setIsCompletedCountVisible(!isCompletedCountVisible)}
          >
            <div className="w-3 h-3 bg-green-600 rounded-sm"></div>
            <span>Completed Count</span>
          </div>
          <select
            value={completedInterval}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setCompletedInterval(e.target.value as CompletedInterval)}
            className={`px-2 py-1 text-xs font-medium rounded border transition-colors cursor-pointer ${
              isDarkMode
                ? 'bg-gray-800 border-gray-600 text-gray-200'
                : 'bg-white border-gray-300 text-gray-700'
            }`}
          >
            {COMPLETED_INTERVAL_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="ml-auto">
          <button
            onClick={() => setIsDarkMode(!isDarkMode)}
            className={`px-3 py-1.5 rounded text-xs font-medium transition-colors ${
              isDarkMode 
                ? 'bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-600' 
                : 'bg-gray-100 hover:bg-gray-200 text-gray-800 border border-gray-300'
            }`}
          >
            {isDarkMode ? '☀️ Light Mode' : '🌙 Dark Mode'}
          </button>
        </div>
      </div>
    </div>
  );
}

initializeBlock({ interface: () => <ProjectsInProgressChart /> });