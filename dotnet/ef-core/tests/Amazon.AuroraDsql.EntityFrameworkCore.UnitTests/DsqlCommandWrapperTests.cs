// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: Apache-2.0

using System;
using Amazon.AuroraDsql.EntityFrameworkCore.Infrastructure;
using Npgsql;
using Xunit;

namespace Amazon.AuroraDsql.EntityFrameworkCore.UnitTests;

public class DsqlCommandWrapperTests
{
    [Theory]
    [InlineData("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE")]
    [InlineData("SET LOCAL TRANSACTION ISOLATION LEVEL READ COMMITTED")]
    [InlineData("LOCK TABLE orders IN ACCESS EXCLUSIVE MODE")]
    public void ExecuteNonQuery_SuppressesUnsupportedCommands(string sql)
    {
        using var connection = new NpgsqlConnection();
        using var command = new DsqlCommandWrapper(new NpgsqlCommand(sql), connection, logger: null);

        Assert.Equal(0, command.ExecuteNonQuery());
    }

    // The inner command has no connection, so reaching it throws. That shows
    // the wrapper passed the savepoint command through instead of suppressing it.
    [Theory]
    [InlineData("SAVEPOINT \"__EFSavePoint\"")]
    [InlineData("RELEASE SAVEPOINT \"__EFSavePoint\"")]
    [InlineData("ROLLBACK TO SAVEPOINT \"__EFSavePoint\"")]
    [InlineData("ROLLBACK TO \"__EFSavePoint\"")]
    public void ExecuteNonQuery_PassesSavepointCommandsThrough(string sql)
    {
        using var connection = new NpgsqlConnection();
        using var command = new DsqlCommandWrapper(new NpgsqlCommand(sql), connection, logger: null);

        Assert.Throws<InvalidOperationException>(() => command.ExecuteNonQuery());
    }
}
