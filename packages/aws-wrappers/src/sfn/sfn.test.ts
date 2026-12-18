import { Logger } from '@aws-lambda-powertools/logger';
import type { ExecutionListItem } from '@aws-sdk/client-sfn';
import {
    DescribeExecutionCommand,
    ListExecutionsCommand,
    SFNClient,
    StartExecutionCommand,
    StopExecutionCommand,
} from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StepFunctionsService } from './sfn';

const sfnMock = mockClient(SFNClient);
const stateMachineArn = 'arn:aws:states:us-east-1:0:stateMachine:test';

const runningExecution = (executionArn: string): ExecutionListItem => ({
    executionArn,
    stateMachineArn,
    name: executionArn,
    status: 'RUNNING',
    startDate: new Date(),
});

describe('StepFunctionsService', () => {
    afterEach(() => {
        sfnMock.reset();
    });

    it('constructs with default logger and client when no options supplied', () => {
        expect(() => new StepFunctionsService()).not.toThrow();
    });

    describe('listExecutions', () => {
        it('concatenates executions across pages', async () => {
            sfnMock
                .on(ListExecutionsCommand)
                .resolvesOnce({
                    executions: [
                        {
                            executionArn: 'arn-1',
                            stateMachineArn,
                            name: 'e1',
                            status: 'RUNNING',
                            startDate: new Date(),
                        },
                    ],
                    nextToken: 'tok',
                })
                .resolves({
                    executions: [
                        {
                            executionArn: 'arn-2',
                            stateMachineArn,
                            name: 'e2',
                            status: 'SUCCEEDED',
                            startDate: new Date(),
                        },
                    ],
                });

            const service = new StepFunctionsService({ client: new SFNClient({}) });

            const result = await service.listExecutions({ stateMachineArn });

            expect(result.map(e => e.executionArn)).toEqual(['arn-1', 'arn-2']);
            expect(sfnMock.commandCalls(ListExecutionsCommand)).toHaveLength(2);
        });

        it('returns an empty array when no executions exist', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({});
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await expect(service.listExecutions({ stateMachineArn })).resolves.toEqual([]);
        });

        it("leaves the caller's input unchanged after walking every page", async () => {
            sfnMock
                .on(ListExecutionsCommand)
                .resolvesOnce({ executions: [runningExecution('arn-1')], nextToken: 'tok' })
                .resolves({ executions: [runningExecution('arn-2')] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });
            const input = { stateMachineArn };

            await service.listExecutions(input);

            expect(input).toStrictEqual({ stateMachineArn });
        });

        it('starts from a caller-supplied nextToken', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.listExecutions({ stateMachineArn, nextToken: 'start' });

            expect(sfnMock.commandCalls(ListExecutionsCommand)[0]?.args[0].input.nextToken).toBe(
                'start'
            );
        });
    });

    describe('hasRunningExecution', () => {
        it('returns false when no executions are running', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await expect(service.hasRunningExecution(stateMachineArn)).resolves.toBe(false);
        });

        it('returns true when an execution is running', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [runningExecution('arn-1')] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await expect(service.hasRunningExecution(stateMachineArn)).resolves.toBe(true);
        });

        it('asks only for a single RUNNING execution by default', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.hasRunningExecution(stateMachineArn);

            expect(sfnMock.commandCalls(ListExecutionsCommand)[0]?.args[0].input).toEqual({
                stateMachineArn,
                statusFilter: 'RUNNING',
                maxResults: 1,
            });
        });

        it('asks for two executions when one is excluded', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.hasRunningExecution(stateMachineArn, { excluding: 'arn-self' });

            expect(sfnMock.commandCalls(ListExecutionsCommand)[0]?.args[0].input).toEqual({
                stateMachineArn,
                statusFilter: 'RUNNING',
                maxResults: 2,
            });
        });

        it('returns false when the only running execution is the excluded one', async () => {
            sfnMock
                .on(ListExecutionsCommand)
                .resolves({ executions: [runningExecution('arn-self')] });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await expect(
                service.hasRunningExecution(stateMachineArn, { excluding: 'arn-self' })
            ).resolves.toBe(false);
        });

        it.each([
            ['first', ['arn-self', 'arn-other']],
            ['second', ['arn-other', 'arn-self']],
        ])(
            'returns true when another execution runs and the excluded one is returned %s',
            async (_position, arns) => {
                sfnMock
                    .on(ListExecutionsCommand)
                    .resolves({ executions: arns.map(runningExecution) });
                const service = new StepFunctionsService({ client: new SFNClient({}) });

                await expect(
                    service.hasRunningExecution(stateMachineArn, { excluding: 'arn-self' })
                ).resolves.toBe(true);
            }
        );

        it('makes a single request and does not follow nextToken', async () => {
            sfnMock
                .on(ListExecutionsCommand)
                .resolves({ executions: [runningExecution('arn-self')], nextToken: 'more' });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.hasRunningExecution(stateMachineArn, { excluding: 'arn-self' });

            expect(sfnMock.commandCalls(ListExecutionsCommand)).toHaveLength(1);
        });

        it('propagates SDK errors', async () => {
            sfnMock.on(ListExecutionsCommand).rejects(new Error('throttled'));
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await expect(service.hasRunningExecution(stateMachineArn)).rejects.toThrow('throttled');
        });

        it('logs the state machine and excluded execution once at INFO', async () => {
            sfnMock.on(ListExecutionsCommand).resolves({ executions: [] });
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new StepFunctionsService({ client: new SFNClient({}), logger });

            await service.hasRunningExecution(stateMachineArn, { excluding: 'arn-self' });

            expect(infoSpy).toHaveBeenCalledTimes(1);
            expect(infoSpy.mock.calls[0]?.[1]).toEqual({ stateMachineArn, excluding: 'arn-self' });
        });
    });

    describe('pass-through commands', () => {
        it('startExecution sends a StartExecutionCommand', async () => {
            sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'arn-1' });
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.startExecution({ stateMachineArn, input: '{}' });

            expect(sfnMock.commandCalls(StartExecutionCommand)).toHaveLength(1);
        });

        it('startExecution omits the execution input from the INFO log', async () => {
            sfnMock.on(StartExecutionCommand).resolves({ executionArn: 'arn-1' });
            const logger = new Logger();
            logger.setLogLevel('INFO');
            const infoSpy = vi.spyOn(logger, 'info');
            const service = new StepFunctionsService({ client: new SFNClient({}), logger });

            await service.startExecution({
                stateMachineArn,
                name: 'exec-1',
                input: JSON.stringify({ customerEmail: 'pii@example.com' }),
            });

            const [, payload] = infoSpy.mock.calls[0] ?? [];
            const loggedInput = (payload as { input: object }).input;
            expect(loggedInput).not.toHaveProperty('input');
        });

        it('describeExecution sends a DescribeExecutionCommand', async () => {
            sfnMock.on(DescribeExecutionCommand).resolves({});
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.describeExecution({ executionArn: 'arn-1' });

            expect(sfnMock.commandCalls(DescribeExecutionCommand)).toHaveLength(1);
        });

        it('stopExecution sends a StopExecutionCommand', async () => {
            sfnMock.on(StopExecutionCommand).resolves({});
            const service = new StepFunctionsService({ client: new SFNClient({}) });

            await service.stopExecution({ executionArn: 'arn-1' });

            expect(sfnMock.commandCalls(StopExecutionCommand)).toHaveLength(1);
        });
    });
});
